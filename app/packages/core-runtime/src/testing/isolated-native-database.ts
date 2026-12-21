import { asc, eq, sql } from 'drizzle-orm';
import {
  Array as EffectArray,
  Cause,
  Clock,
  Config,
  Console,
  DateTime,
  Duration,
  Effect,
  Exit,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';
import type { PlatformError } from 'effect';

import type { CoreTransaction } from '../db/types.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../db/client.ts';
import { defineDatabaseIdentityEnrollment, SHARED_RUNTIME_IDENTITY } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import { loadDatabaseConnectionPair, parseDatabaseConnectionPair } from '../db/config.ts';
import type { DatabaseConnectionPair, DatabaseConfigValue } from '../db/config.ts';
import { validateActiveApplicationCompositionSnapshot } from '../modules/active-application-composition.ts';
import type { ActiveApplicationCompositionSnapshot } from '../modules/active-application-composition.ts';
import { applicationCompositionAuthority, applicationCompositionDurableWork } from '../db/schema.ts';
import {
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
  sealApplicationCompositionAuthority,
} from '../modules/application-composition-authority.ts';
import { CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS } from '../outbox/core-system-subscriptions.ts';
import { attachOwnedNativeFixtureLease, verifyOwnedNativeFixtureLease } from './owned-native-fixture-lease.ts';
import type { OwnedNativeDatabaseFixtureIdentity } from './owned-native-fixture-lease.ts';

export class IsolatedNativeDatabaseError extends Schema.TaggedError<IsolatedNativeDatabaseError>()(
  'IsolatedNativeDatabaseError',
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())), reason: Schema.String },
) {}

const unavailable = (reason = 'The isolated native test database is unavailable', cause?: unknown) =>
  new IsolatedNativeDatabaseError({ cause: Redacted.make(cause), reason });
// The migration has no output protocol. Wait for the leader, not EOF on inherited pipes,
// and release its process group before returning control to the database fixture.
export const runIsolatedCoreMigration = Effect.fn('IsolatedNativeDatabase.runCoreMigration')(function* run(
  command: ChildProcess.StandardCommand,
  timeout: Duration.Input = '30 seconds',
) {
  const stages = [
    'startup-connect',
    'source-validation',
    'snapshot-check-entry',
    'checker-spawned',
    'checker-exited-before-release',
    'transaction',
    'teardown',
  ];
  const receipts: string[] = [];
  let index = 0;
  let phase = 'spawn';
  const [elapsed, failure, stage, received] = yield* Effect.gen(function* waitForMigration() {
    const launched = yield* Clock.monotonicTimeNanos;
    const child = yield* ChildProcess.make(command.command, command.args, {
      ...command.options,
      additionalFds: { fd3: { type: 'output' } },
      forceKillAfter: '2 seconds',
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'ignore',
    });
    // Only exitCode determines completion. Drain fd 3 independently, retaining no child output.
    yield* child.getOutputFd(3).pipe(
      Stream.runForEach((bytes) =>
        Clock.monotonicTimeNanos.pipe(
          Effect.flatMap((now) => {
            const offset = Number((now - launched) / 1_000_000n);
            for (const byte of bytes) {
              if (index < 0 || byte !== index + 1 || byte >= stages.length) {
                index = -1;
                break;
              }
              index = byte;
              receipts.push(`${stages[index]}:${offset > 999_999 ? '>999999' : offset}ms`);
            }
            return Effect.void;
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    phase = 'exit';
    return yield* child.exitCode;
  }).pipe(
    Effect.timeout(timeout),
    Effect.match({
      onFailure: (error) => (Cause.isTimeoutError(error) ? 'timed out' : 'platform failure'),
      onSuccess: (code) => (code === 0 ? undefined : `exited with code ${code}`),
    }),
    Effect.timed,
    Effect.map(
      ([duration, result]) =>
        [
          duration,
          result,
          phase === 'spawn' ? 'unknown' : (stages[index] ?? 'unknown'),
          result !== undefined && index > 0 ? `, best-effort receipt offsets from launch=[${receipts.join(', ')}]` : '',
        ] as const,
    ),
    Effect.scoped,
  );
  if (failure !== undefined) {
    return yield* unavailable(
      `The isolated Core migration ${failure} (phase=${phase}, stage=${stage}${received}, elapsed=${Math.round(Duration.toMillis(elapsed))}ms)`,
    );
  }
  return yield* Effect.void;
});

const dumpFailed = (cause?: unknown) => unavailable('Schema-only dump failed', cause);
const restoreFailed = (cause?: unknown) => unavailable('Schema-only restore failed', cause);
const prefix = 'ontos_test_party_gateway_';
const emptyCloneRowsSchema = Schema.Array(Schema.Struct({ populated: Schema.Literal(false) }));
/**
 * Migration-owned reference rows a schema-only clone must carry. Catalog's standard symbol facts
 * are written only by migration 20261217123903 and the runtime may only read them, so the
 * schema-only dump drops them.
 */
const MIGRATION_REFERENCE_TABLES = [{ schema: 'catalog', table: 'standard_symbol_conversions' }] as const;
const migrationReferenceRestoreFailed = (cause?: unknown) =>
  unavailable('Unable to restore migration reference rows', cause);

/**
 * The container that serves the local test PostgreSQL. The shared development Compose service is
 * the default; a suite running against a disposable, lane-owned database names its own container
 * (`ONTOS_TEST_DB_CONTAINER`) and its own URLs (`DATABASE_ADMIN_URL`, `DATABASE_URL`) instead.
 */
const DEFAULT_DATABASE_CONTAINER = 'ontos-db';
const databaseContainer = Config.option(Config.String('ONTOS_TEST_DB_CONTAINER')).pipe(
  Effect.map((configured) => {
    const name = Option.getOrElse(configured, () => DEFAULT_DATABASE_CONTAINER).trim();
    return name.length === 0 ? DEFAULT_DATABASE_CONTAINER : name;
  }),
);

const replaceDatabase = (configuration: DatabaseConfigValue, database: string) => {
  const url = new URL(configuration.connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

const postgresTool = Effect.fn('IsolatedNativeDatabase.postgresTool')(function* postgresToolCommand(
  configuration: DatabaseConfigValue,
  program: 'pg_dump' | 'pg_restore',
  args: readonly string[],
  input?: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
) {
  const url = new URL(configuration.connectionString);
  const [path, container] = yield* Effect.all(
    [
      Config.String('PATH').pipe(
        Effect.mapError((cause) => unavailable('Unable to resolve PostgreSQL tool PATH', cause)),
      ),
      databaseContainer,
    ],
    { concurrency: 2 },
  );
  return yield* ChildProcess.make(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      'PGPASSWORD',
      container,
      program,
      '--host',
      'localhost',
      '--username',
      configuration.user,
      '--dbname',
      configuration.database,
      ...args,
    ],
    {
      env: { PATH: path, PGPASSWORD: decodeURIComponent(url.password) },
      stderr: 'pipe',
      stdin: input ?? 'pipe',
      stdout: 'pipe',
    },
  );
});

const schemaOnly = 'schema-only' as const;
const symmyDemoAuthorityPurpose = 'demo-symmy-authority-bootstrap';
const browserCompositionPurpose = 'implementation-1296-browser-composition';
const exactDeadlinePurpose = 'stabilization-1271-exact-obligation-deadline';
const shellAuthPurpose = 'stabilization-1287-shell-auth';
const assortmentAuthorizationPurpose = 'implementation-1290-assortment-authorization';
const retainedPrivacyPurpose = 'stabilization-1258-privacy-drain';
/** The core-system Outbox claim and publication-drain suite (`scripts/integration/core-system-outbox-drain`). */
const coreSystemDrainPurpose = 'publication-drain-core-system';
/** Idle Outbox work crossing a release boundary (`scripts/integration/outbox-release-carry-over`). */
const releaseCarryOverPurpose = 'publication-release-carry-over';
const symmyDemoSourcePolicyPurpose = 'demo-symmy-source-policy-bootstrap';
const preproposalSourcePurpose = 'implementation-1290-preproposal-native-source';
type IsolatedNativeDatabaseInput = (
  | {
      readonly compositionSnapshot?: never;
      readonly mode: typeof schemaOnly;
      readonly purpose:
        | typeof browserCompositionPurpose
        | typeof retainedPrivacyPurpose
        | typeof preproposalSourcePurpose
        | typeof symmyDemoAuthorityPurpose
        | typeof symmyDemoSourcePolicyPurpose;
    }
  | {
      readonly compositionSnapshot: ActiveApplicationCompositionSnapshot;
      readonly mode: typeof schemaOnly;
      readonly purpose:
        | 'stabilization-1196-product-create'
        | 'implementation-1126-group-definition'
        | 'implementation-1134-inventory-source-import-receipt'
        | 'implementation-1197-profile-ico'
        | 'implementation-1096-registered-workload-gateway'
        | 'implementation-1096-profile-source'
        | 'implementation-1096-address-source'
        | 'implementation-1096-privacy-ico-reads'
        | 'implementation-1096-privacy-business-reads'
        | 'implementation-1096-privacy-measure-native-helper'
        | 'implementation-1131-price-group-assignment-receipt'
        | 'stabilization-1229-payment-entitlement'
        | 'stabilization-1232-current-access'
        | 'stabilization-1238-invitation-claim'
        | 'stabilization-1282-verification-settlement'
        | 'stabilization-1231-redemption-restart'
        | 'stabilization-1263-optional-configuration'
        | 'stabilization-1266-quantity-profile-admission'
        | 'stabilization-1230-preference-period'
        | 'stabilization-1267-party-gateway'
        | typeof shellAuthPurpose
        | typeof assortmentAuthorizationPurpose
        | 'stabilization-1268-address-plan'
        | 'stabilization-1261-retained-purpose-withdrawal'
        | 'stabilization-1247-set-component-current-closure'
        | 'stabilization-1253-product-axis-allowance'
        | 'stabilization-1249-promotion-eligible-subset'
        | 'stabilization-1262-catalog-public-reads'
        | 'stabilization-1278-bulk-intent'
        | 'stabilization-1256-approval-currentness'
        | 'stabilization-1257-approval-fresh-proof'
        | 'stabilization-1239-reviewed-match-reuse'
        | 'stabilization-1281-original-input'
        | 'stabilization-1240-identifier-correction-reuse'
        | 'stabilization-1246-approval-post-lock-expiry'
        | 'stabilization-1275-notice-instants'
        | 'stabilization-1274-media-ordering'
        | 'stabilization-1241-guest-evidence'
        | 'stabilization-1265-dsr-multi-owner'
        | 'stabilization-1251-postal-future-end'
        | 'stabilization-1254-retained-controlled-values'
        | 'stabilization-1269-override-target-existence'
        | typeof exactDeadlinePurpose
        | 'stabilization-1270-set-effective-revision'
        | 'stabilization-1252-retired-sibling'
        | 'stabilization-1273-group-archive-scheduled-end'
        | 'stabilization-1272-party-controller'
        | 'stabilization-1225-whole-candidate'
        | 'stabilization-1225-cart-population'
        | 'stabilization-1280-person-owner'
        | 'implementation-1633-owner-read-admission'
        | 'implementation-1752-privacy-admission'
        | 'implementation-1618-owner-admission';
    }
  | {
      readonly mode: 'empty';
      readonly purpose:
        | 'implementation-1118-symmy-job-admission'
        | 'implementation-1417-storefront-client-binding'
        | 'implementation-1710-channel-publication'
        | 'implementation-1692-catalog-product-inventory'
        | 'stabilization-1287-core-operation-fence'
        | 'stabilization-1229-payment-entitlement'
        | 'stabilization-1234-outbox-clock'
        | 'stabilization-1235-inventory-release'
        | 'stabilization-1237-protection-intent'
        | 'stabilization-1260-privacy-legacy'
        | 'stabilization-1264-terminal-protection-health'
        | typeof retainedPrivacyPurpose
        | 'stabilization-1257-approval-fresh-proof'
        | 'stabilization-1274-media-ordering'
        | 'stabilization-1270-set-effective-revision'
        | 'stabilization-1250-market-revision'
        | 'stabilization-1248-price-group-effective-period'
        | 'stabilization-1281-party-legacy'
        | 'party-verification-removal'
        | 'merchandise-tax-classification'
        | 'finance-won-opportunity-settlement'
        | 'github-325-portal-permission-backfill'
        | typeof coreSystemDrainPurpose
        | typeof releaseCarryOverPurpose
        | 'performance-1599-released-search-gates'
        | typeof exactDeadlinePurpose;
    }
) & {
  /** Enrollment whose gateway audiences the isolated trust catalog mirrors; Core-only fixtures enroll none. */
  readonly databaseIdentities?: DatabaseIdentityEnrollment;
  /** Explicit test-runner configuration; validated again and still restricted to local isolated databases. */
  readonly sourceConnections?: DatabaseConnectionPair;
};

export type IsolatedNativeDatabasePurpose = IsolatedNativeDatabaseInput['purpose'];

export interface OwnedNativeDatabaseExpectation {
  readonly adminConnectionString: Redacted.Redacted;
  readonly purpose?: IsolatedNativeDatabasePurpose;
  readonly runtimeConnectionString?: Redacted.Redacted;
}

/** Proves this exact live test clone's ownership; it supplies no operational scope or business authority. */
export const requireOwnedNativeDatabaseFixture = Effect.fn('IsolatedNativeDatabase.requireOwnedFixture')(
  function* requireOwnedNativeDatabaseFixture(
    fixture: OwnedNativeDatabaseFixtureIdentity,
    expected: OwnedNativeDatabaseExpectation,
  ) {
    return yield* verifyOwnedNativeFixtureLease(fixture, expected, () =>
      unavailable('An authentic live isolated database fixture is required'),
    );
  },
);

const supportsPurpose = (input: IsolatedNativeDatabaseInput) =>
  input.mode === schemaOnly
    ? [
        browserCompositionPurpose,
        retainedPrivacyPurpose,
        preproposalSourcePurpose,
        symmyDemoAuthorityPurpose,
        symmyDemoSourcePolicyPurpose,
        'stabilization-1196-product-create',
        'implementation-1126-group-definition',
        'implementation-1134-inventory-source-import-receipt',
        'implementation-1197-profile-ico',
        'implementation-1096-registered-workload-gateway',
        'implementation-1096-profile-source',
        'implementation-1096-address-source',
        'implementation-1096-privacy-ico-reads',
        'implementation-1096-privacy-business-reads',
        'implementation-1096-privacy-measure-native-helper',
        'implementation-1131-price-group-assignment-receipt',
        'stabilization-1229-payment-entitlement',
        'stabilization-1232-current-access',
        'stabilization-1238-invitation-claim',
        'stabilization-1282-verification-settlement',
        'stabilization-1231-redemption-restart',
        'stabilization-1263-optional-configuration',
        'stabilization-1266-quantity-profile-admission',
        'stabilization-1230-preference-period',
        'stabilization-1267-party-gateway',
        shellAuthPurpose,
        assortmentAuthorizationPurpose,
        'stabilization-1268-address-plan',
        'stabilization-1261-retained-purpose-withdrawal',
        'stabilization-1247-set-component-current-closure',
        'stabilization-1253-product-axis-allowance',
        'stabilization-1249-promotion-eligible-subset',
        'stabilization-1262-catalog-public-reads',
        'stabilization-1278-bulk-intent',
        'stabilization-1256-approval-currentness',
        'stabilization-1257-approval-fresh-proof',
        'stabilization-1239-reviewed-match-reuse',
        'stabilization-1281-original-input',
        'stabilization-1240-identifier-correction-reuse',
        'stabilization-1246-approval-post-lock-expiry',
        'stabilization-1275-notice-instants',
        'stabilization-1274-media-ordering',
        'stabilization-1241-guest-evidence',
        'stabilization-1265-dsr-multi-owner',
        'stabilization-1251-postal-future-end',
        'stabilization-1254-retained-controlled-values',
        'stabilization-1269-override-target-existence',
        exactDeadlinePurpose,
        'stabilization-1270-set-effective-revision',
        'stabilization-1252-retired-sibling',
        'stabilization-1273-group-archive-scheduled-end',
        'stabilization-1272-party-controller',
        'stabilization-1225-whole-candidate',
        'stabilization-1225-cart-population',
        'stabilization-1280-person-owner',
        'implementation-1633-owner-read-admission',
        'implementation-1752-privacy-admission',
        'implementation-1618-owner-admission',
      ].includes(input.purpose)
    : input.mode === 'empty' &&
      [
        'implementation-1118-symmy-job-admission',
        'implementation-1417-storefront-client-binding',
        'implementation-1710-channel-publication',
        'implementation-1692-catalog-product-inventory',
        'stabilization-1287-core-operation-fence',
        'stabilization-1229-payment-entitlement',
        'stabilization-1234-outbox-clock',
        'stabilization-1235-inventory-release',
        'stabilization-1237-protection-intent',
        'stabilization-1260-privacy-legacy',
        coreSystemDrainPurpose,
        releaseCarryOverPurpose,
        'stabilization-1264-terminal-protection-health',
        retainedPrivacyPurpose,
        'stabilization-1257-approval-fresh-proof',
        'stabilization-1274-media-ordering',
        'stabilization-1270-set-effective-revision',
        'stabilization-1250-market-revision',
        'stabilization-1248-price-group-effective-period',
        'stabilization-1281-party-legacy',
        'party-verification-removal',
        'merchandise-tax-classification',
        'finance-won-opportunity-settlement',
        'github-325-portal-permission-backfill',
        'performance-1599-released-search-gates',
        exactDeadlinePurpose,
      ].includes(input.purpose);

const supportsOwnedReplacement = (input: IsolatedNativeDatabaseInput): boolean =>
  (input.mode === 'empty' && (input.purpose === exactDeadlinePurpose || input.purpose === retainedPrivacyPurpose)) ||
  (input.mode === schemaOnly && input.purpose === retainedPrivacyPurpose) ||
  (input.mode === schemaOnly && input.purpose === shellAuthPurpose);

const databaseCreation = Effect.fn('IsolatedNativeDatabase.databaseCreation')(function* databaseCreation(input: {
  readonly admin: Effect.Success<ReturnType<typeof makeCoreDatabase>>;
  readonly databaseName: string;
  readonly mode: IsolatedNativeDatabaseInput['mode'];
  readonly sourceDatabase: string;
}) {
  const template = yield* Config.all({
    database: Config.option(Config.String('ONTOS_TEST_SCHEMA_TEMPLATE')),
    source: Config.option(Config.String('ONTOS_TEST_SCHEMA_TEMPLATE_SOURCE')),
  });
  const useTemplate =
    input.mode === schemaOnly &&
    Option.isSome(template.database) &&
    Option.isSome(template.source) &&
    template.source.value === input.sourceDatabase;
  let createDatabase = sql`create database ${sql.identifier(input.databaseName)}`;
  if (useTemplate && Option.isSome(template.database)) {
    const name = template.database.value;
    if (!/^ontos_ci_schema_template$/u.test(name)) {
      return yield* unavailable('Invalid CI schema template');
    }
    const [identity] = yield* input.admin.executor.execute<{ readonly valid: boolean }>(
      sql`select datistemplate and not datallowconn and pg_get_userbyid(datdba)=current_user as valid
        from pg_database where datname=${name}`,
      'objects',
    );
    if (identity?.valid !== true) {
      return yield* unavailable('CI schema template must be immutable and owned by the source administrator');
    }
    createDatabase = sql`create database ${sql.identifier(input.databaseName)} template ${sql.identifier(name)}`;
  }
  return { createDatabase, restoreSchema: input.mode === schemaOnly && !useTemplate, useTemplate };
});

/**
 * A fresh schema-only database; it never drains, copies, or deletes the source database's business,
 * trust or tenant data, and copies only migration-owned reference rows the schema-only dump drops.
 */
export const makeIsolatedNativeDatabaseFixture = Effect.fn('IsolatedNativeDatabase.make')(
  function* makeIsolatedNativeDatabaseFixture(input: IsolatedNativeDatabaseInput) {
    if (!supportsPurpose(input)) {
      return yield* unavailable('Unsupported isolated database test purpose');
    }
    const ownedPurpose = input.purpose;
    const snapshot =
      input.mode === schemaOnly && input.compositionSnapshot !== undefined
        ? yield* validateActiveApplicationCompositionSnapshot(input.compositionSnapshot).pipe(
            Effect.mapError((cause) => unavailable('Invalid isolated test composition', cause)),
          )
        : undefined;
    const deployment = yield* Config.option(Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT'));
    if (Option.isSome(deployment) && ['stage', 'production'].includes(deployment.value)) {
      return yield* unavailable('Isolated native database fixtures are forbidden in deployed environments');
    }
    const source = yield* (
      input.sourceConnections === undefined
        ? loadDatabaseConnectionPair({ envPath: '/dev/null' })
        : parseDatabaseConnectionPair({
            DATABASE_ADMIN_URL: input.sourceConnections.admin.connectionString,
            DATABASE_URL: input.sourceConnections.runtime.connectionString,
          })
    ).pipe(Effect.mapError((cause) => unavailable(undefined, cause)));
    if (
      ![source.admin, source.runtime].every((configuration) => ['localhost', '127.0.0.1'].includes(configuration.host))
    ) {
      return yield* unavailable('Isolated native test databases require localhost');
    }
    const crypto = yield* SecureRandom.SecureRandom;
    const cloneStarted = yield* Clock.monotonicTimeNanos;
    const databaseName = `${prefix}${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
    /**
     * The enrollment the clone's roles and trust routines are matched against. A suite with dedicated
     * database identities supplies its own; a Core-only suite enrolls none, exactly as a deployment
     * that composes no owner identity would.
     */
    const enrollment = input.databaseIdentities ?? defineDatabaseIdentityEnrollment([]);
    const connections = yield* parseDatabaseConnectionPair({
      DATABASE_ADMIN_URL: replaceDatabase(source.admin, databaseName),
      DATABASE_URL: replaceDatabase(source.runtime, databaseName),
    }).pipe(Effect.mapError((cause) => unavailable(undefined, cause)));
    // A separate pool scope outlives cleanup. Later owner/process scopes close first.
    const sourceScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(sourceScope, exit));
    const admin = yield* makeCoreDatabase(source.admin, DATABASE_POOLS.operator).pipe(
      Scope.provide(sourceScope),
      Effect.mapError((cause) => unavailable(undefined, cause)),
    );
    const creation = yield* databaseCreation({
      admin,
      databaseName,
      mode: input.mode,
      sourceDatabase: source.admin.database,
    });
    yield* Effect.acquireRelease(
      admin.executor
        .execute(creation.createDatabase, 'objects')
        .pipe(Effect.mapError((cause) => unavailable('Unable to create the isolated test database', cause))),
      () => {
        if (
          !databaseName.startsWith(prefix) ||
          databaseName === source.admin.database ||
          databaseName === source.runtime.database
        ) {
          return Effect.die(unavailable('Unsafe isolated database cleanup target'));
        }
        return admin.executor.execute(sql`drop database ${sql.identifier(databaseName)}`, 'objects').pipe(
          Effect.mapError((cause) => unavailable('Unable to drop the isolated test database', cause)),
          Effect.orDie,
          Effect.asVoid,
        );
      },
    );
    if (creation.restoreSchema) {
      // Finish the schema-only archive before restoring it. Plain SQL can end cleanly
      // before its trailing grants; pg_restore validates the archive and commits schema,
      // policies and grants together. No source data or keys enter this archive.
      yield* Effect.gen(function* cloneSchemaArchive() {
        const sourceDump = yield* postgresTool(source.admin, 'pg_dump', [
          '--schema-only',
          '--no-comments',
          '--format=custom',
        ]).pipe(Effect.mapError(dumpFailed));
        const [dumpExit, archive] = yield* Effect.all(
          [sourceDump.exitCode, Stream.runCollect(sourceDump.stdout), Stream.runDrain(sourceDump.stderr)],
          { concurrency: 3 },
        ).pipe(Effect.mapError(dumpFailed));
        if (dumpExit !== 0) {
          return yield* dumpFailed();
        }
        const restore = yield* postgresTool(
          connections.admin,
          'pg_restore',
          ['--schema-only', '--exit-on-error', '--single-transaction'],
          Stream.fromIterable(archive),
        ).pipe(Effect.mapError(restoreFailed));
        const [restoreExit] = yield* Effect.all(
          [restore.exitCode, Stream.runDrain(restore.stderr), Stream.runDrain(restore.stdout)],
          { concurrency: 3 },
        ).pipe(Effect.mapError(restoreFailed));
        if (restoreExit !== 0) {
          return yield* restoreFailed();
        }
        return yield* Effect.void;
      }).pipe(
        Effect.timeoutOrElse({
          duration: '30 seconds',
          orElse: () => Effect.fail(unavailable('Schema-only clone timed out')),
        }),
      );
    }
    const schemaPrepared = yield* Clock.monotonicTimeNanos;
    const isolatedScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(isolatedScope, exit));
    const { clone, runtimeRole } = yield* Effect.all(
      {
        clone: makeCoreDatabase(connections.admin, DATABASE_POOLS.operator).pipe(
          Scope.provide(isolatedScope),
          Effect.mapError((cause) => unavailable(undefined, cause)),
        ),
        // Role validation is the only use of this runtime pool. Close it before any caller observes a baseline.
        runtimeRole: Effect.scoped(
          Effect.gen(function* validateIsolatedRuntimeRole() {
            const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
            return yield* runtime.executor.execute<{
              readonly rolbypassrls: boolean;
              readonly rolsuper: boolean;
            }>(sql`select rolbypassrls,rolsuper from pg_roles where rolname=current_user`, 'objects');
          }),
        ).pipe(Effect.mapError((cause) => unavailable(undefined, cause))),
      },
      { concurrency: 2 },
    );
    // Clone fidelity is tested in Core's integration suite, not re-audited before every business
    // scenario. Each acquisition still requires successful PostgreSQL tools, a safe runtime role,
    // empty cloned tables, and scope-owned cleanup.
    const [role] = runtimeRole;
    if (!Schema.is(Schema.Struct({ rolbypassrls: Schema.Literal(false), rolsuper: Schema.Literal(false) }))(role)) {
      return yield* unavailable('Unsafe isolated runtime role');
    }
    const tables = yield* clone.executor
      .execute<{ readonly schemaname: string; readonly tablename: string }>(
        sql`select schemaname,tablename from pg_tables where schemaname not in ('pg_catalog','information_schema') order by schemaname,tablename`,
        'objects',
      )
      .pipe(Effect.mapError((cause) => unavailable(undefined, cause)));
    // Keep the exact per-table emptiness proof, but avoid hundreds of serial driver round trips.
    // Bounded UNION batches also keep PostgreSQL's planner stack independent of the schema's total size.
    yield* Effect.forEach(
      EffectArray.chunksOf(tables, 64),
      Effect.fn('IsolatedNativeDatabase.assertEmpty')(function* assertEmpty(batch) {
        const rows = yield* clone.executor
          .execute<{ readonly populated: boolean }>(
            sql.join(
              batch.map(
                (table) =>
                  sql`select exists(select 1 from ${sql.identifier(table.schemaname)}.${sql.identifier(table.tablename)} limit 1) as populated`,
              ),
              sql` union all `,
            ),
            'objects',
          )
          .pipe(Effect.mapError((cause) => unavailable(undefined, cause)));
        if (rows.length !== batch.length || !Schema.is(emptyCloneRowsSchema)(rows)) {
          return yield* unavailable('Schema-only clone contains source data');
        }
        return yield* Effect.void;
      }),
      { concurrency: 1 },
    );
    const emptyVerified = yield* Clock.monotonicTimeNanos;
    if (
      input.mode === schemaOnly &&
      tables.some(
        ({ schemaname, tablename }) =>
          schemaname === 'trust' && ['scope_sealing_keys', 'gateway_audience_roles'].includes(tablename),
      )
    ) {
      // pg_dump deliberately carries no rows. Only after every cloned table proved empty,
      // recreate the migration's technical HMAC state using fresh database-local entropy.
      // Never read source key material, grants, identities or business rows.
      yield* clone.executor
        .transaction(
          Effect.fn('IsolatedNativeDatabase.initializeTrust')(function* initializeTrust(transaction) {
            yield* transaction.execute(
              sql`
              do $$
              declare
                v_key bytea := pg_catalog.sha256(pg_catalog.convert_to(
                  pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text,
                  'UTF8'));
                v_block bytea := v_key || pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
                v_inner bytea := v_block;
                v_outer bytea := v_block;
              begin
                for i in 0..63 loop
                  v_inner := pg_catalog.set_byte(v_inner, i, pg_catalog.get_byte(v_block, i) # 54);
                  v_outer := pg_catalog.set_byte(v_outer, i, pg_catalog.get_byte(v_block, i) # 92);
                end loop;
                insert into trust.scope_sealing_keys (key_id, inner_pad, outer_pad) values (1, v_inner, v_outer);
              end $$`,
              'objects',
            );
            // Match runtime-role bootstrap's canonical enrollment, never source table contents.
            const audienceRoles = enrollment.identities
              .filter(({ scopeAuthority }) => scopeAuthority === 'gateway_grant')
              .flatMap(({ gatewayScopeAudiences, role: audienceRole }) =>
                gatewayScopeAudiences.map((audience) => ({ audience, audienceRole })),
              );
            yield* Effect.forEach(
              audienceRoles,
              ({ audience, audienceRole }) =>
                transaction.execute(
                  sql`insert into trust.gateway_audience_roles (audience, role_name) values (${audience}, ${audienceRole})`,
                  'objects',
                ),
              { concurrency: 1, discard: true },
            );
          }),
        )
        .pipe(Effect.mapError((cause) => unavailable('Unable to initialize isolated trust configuration', cause)));
    }
    const trustPrepared = yield* Clock.monotonicTimeNanos;
    if (input.mode === schemaOnly) {
      // Migration-owned reference rows are written only by migrations and the runtime can only
      // read them, so the schema-only dump carries none. Never invent rows.
      const presentTables = new Set(tables.map(({ schemaname, tablename }) => `${schemaname}.${tablename}`));
      yield* Effect.forEach(
        MIGRATION_REFERENCE_TABLES.filter(({ schema, table }) => presentTables.has(`${schema}.${table}`)),
        Effect.fn('IsolatedNativeDatabase.restoreMigrationReferenceRows')(function* restoreMigrationReferenceRows({
          schema,
          table,
        }): Effect.fn.Return<void, IsolatedNativeDatabaseError> {
          const [sourceRows] = yield* admin.executor
            .execute<{ readonly rows: unknown }>(
              sql`select coalesce(json_agg(t), '[]'::json) as rows from ${sql.identifier(schema)}.${sql.identifier(table)} t`,
              'objects',
            )
            .pipe(Effect.mapError(migrationReferenceRestoreFailed));
          if (!Array.isArray(sourceRows?.rows) || sourceRows.rows.length === 0) {
            return yield* unavailable(`The source has no migration reference rows for ${schema}.${table}`);
          }
          const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(sourceRows.rows).pipe(
            Effect.mapError(migrationReferenceRestoreFailed),
          );
          yield* clone.executor
            .execute(
              sql`insert into ${sql.identifier(schema)}.${sql.identifier(table)} select * from json_populate_recordset(null::${sql.identifier(schema)}.${sql.identifier(table)}, ${json}::json)`,
              'objects',
            )
            .pipe(Effect.mapError(migrationReferenceRestoreFailed));
          return yield* Effect.void;
        }),
        { concurrency: 1, discard: true },
      );
    }
    const referencePrepared = yield* Clock.monotonicTimeNanos;
    // Native receiver stdout is a JSON protocol, not a diagnostic stream.
    yield* Console.error('Native database clone:', {
      emptyVerificationSeconds: Number(emptyVerified - schemaPrepared) / 1e9,
      event: 'native-fixture-database-prepared',
      mode: input.mode,
      referenceSeconds: Number(referencePrepared - trustPrepared) / 1e9,
      schemaSeconds: Number(schemaPrepared - cloneStarted) / 1e9,
      template: creation.useTemplate,
      trustSeconds: Number(trustPrepared - emptyVerified) / 1e9,
    });
    const retainedOriginalEnabled =
      (input.mode === 'empty' || input.mode === schemaOnly) && input.purpose === retainedPrivacyPurpose;
    const assortmentRuntimeEnabled = input.mode === schemaOnly && input.purpose === assortmentAuthorizationPurpose;
    const replacementEnabled = supportsOwnedReplacement(input);
    const retainedReplacementRevision = yield* Ref.make<string | null>(null);
    const replacementState = yield* Ref.make<'unused' | 'pending' | 'published' | 'failed'>('unused');
    const controllerClosed = yield* Ref.make(false);
    yield* Effect.addFinalizer(() => Ref.set(controllerClosed, true));
    const ownedBoundary = Object.freeze({
      adminUser: connections.admin.user,
      database: databaseName,
      runtimeUser: connections.runtime.user,
      sourceAdminDatabase: source.admin.database,
      sourceRuntimeDatabase: source.runtime.database,
    });
    const [nativeOwnedIdentity] = yield* clone.executor
      .execute<{
        readonly databaseOid: string;
        readonly runtimeRoleOid: string;
        readonly serverAddress: string | null;
        readonly serverPort: number | null;
      }>(
        sql`select d.oid::text as "databaseOid",r.oid::text as "runtimeRoleOid",
      inet_server_addr()::text as "serverAddress",inet_server_port() as "serverPort"
      from pg_database d cross join pg_roles r
      where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
        'objects',
      )
      .pipe(Effect.mapError((cause) => unavailable('Unable to capture isolated database identity', cause)));
    let managedInitialRevision: string | undefined;
    let managedInitialObservedAt: number | undefined;
    let managedInitialValidUntil: number | undefined;
    let latestObservationAt: number | undefined;
    const observationRenewal = yield* Semaphore.make(1);
    const publishInitialComposition = Effect.fn('IsolatedNativeDatabase.publishInitialComposition')(
      function* publishInitialComposition(candidate: ActiveApplicationCompositionSnapshot) {
        if (input.purpose === browserCompositionPurpose) {
          return yield* unavailable('The browser fixture exclusively owns publication of its isolated composition');
        }
        const validated = yield* validateActiveApplicationCompositionSnapshot(candidate).pipe(
          Effect.mapError((cause) => unavailable('Invalid isolated test composition', cause)),
        );
        yield* clone.executor
          .transaction(
            Effect.fn('IsolatedNativeDatabase.initialPublication')(function* initialPublication(transaction) {
              yield* lockApplicationCompositionPublication(transaction);
              const existing = yield* transaction
                .select({ key: applicationCompositionAuthority.authorityKey })
                .from(applicationCompositionAuthority)
                .limit(1);
              if (existing.length !== 0) {
                return yield* unavailable('The isolated test database already has composition authority');
              }
              return yield* publishApplicationCompositionAuthority(transaction, validated);
            }),
          )
          .pipe(Effect.mapError((cause) => unavailable('Unable to publish initial isolated composition', cause)));
        managedInitialRevision = validated.composition.revision;
        managedInitialObservedAt = DateTime.toEpochMillis(validated.observedAt);
        latestObservationAt = managedInitialObservedAt;
        managedInitialValidUntil = DateTime.toEpochMillis(validated.validUntil);
        return yield* Effect.void;
      },
    );
    if (snapshot !== undefined) {
      yield* publishInitialComposition(snapshot);
    }
    const migrateCoreSchema = Effect.fn('IsolatedNativeDatabase.migrateCoreSchema')(function* migrateCoreSchema() {
      if (input.mode !== 'empty') {
        return yield* unavailable('Core schema bootstrap requires the empty test database mode');
      }
      // Core's own `db:migrate`: its main and demo migration lineages converge through the reviewed equivalence
      // plan, which a plain `drizzle-kit migrate` would replay twice.
      yield* runIsolatedCoreMigration(
        ChildProcess.make(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
            import { writeSync } from 'node:fs';
            import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
            import { Effect, Layer } from 'effect';
            import { migrationCliProgram } from '../../scripts/migration-convergence-cli.mts';
            const program = migrationCliProgram((stage) => {
              try { writeSync(3, Uint8Array.of(stage)); } catch { /* Diagnostics are optional. */ }
            });
            NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))));
          `,
          ],
          {
            cwd: new URL('../../', import.meta.url).pathname,
            env: {
              DATABASE_ADMIN_URL: connections.admin.connectionString,
              DATABASE_URL: connections.runtime.connectionString,
            },
            extendEnv: true,
          },
        ),
      );
      // Match the Core-only portion of the repository runtime bootstrap. No role flags,
      // passwords, source database privileges or other owner's schema are changed.
      const roleIdentifier = sql.identifier(connections.runtime.user);
      return yield* clone.executor
        .transaction(
          Effect.fn('IsolatedNativeDatabase.bootstrapCoreRuntime')(function* bootstrapCoreRuntime(transaction) {
            yield* transaction.execute(
              sql`grant connect on database ${sql.identifier(connections.admin.database)} to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(sql`grant usage on schema core to ${roleIdentifier}`, 'objects');
            yield* transaction.execute(
              sql`grant select,insert,update,delete on all tables in schema core to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`grant usage,select on all sequences in schema core to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`alter default privileges in schema core grant select,insert,update,delete on tables to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`alter default privileges in schema core grant usage,select on sequences to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`revoke all on table core.application_composition_authority from public,${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`grant select on table core.application_composition_authority to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`revoke all on table core.application_composition_durable_work from public,${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`grant select on table core.application_composition_durable_work to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`revoke all on table core.outbox_delivery_resolutions from public,${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`grant select on table core.outbox_delivery_resolutions to ${roleIdentifier}`,
              'objects',
            );
            yield* transaction.execute(
              sql`revoke all on function core.track_application_composition_durable_work(text,text,text,boolean) from public,${roleIdentifier}`,
              'objects',
            );
            // The enrolled identities' trust routines, such as the Action access-fence lock the shared
            // runtime (and every enrolled Action runner) executes.
            const trustRoutines = enrollment.trustRoutines.filter(({ executableBy }) =>
              executableBy.includes(SHARED_RUNTIME_IDENTITY.role),
            );
            if (trustRoutines.length > 0) {
              yield* transaction.execute(sql`grant usage on schema trust to ${roleIdentifier}`, 'objects');
            }
            yield* Effect.forEach(
              trustRoutines,
              ({ signature }) =>
                transaction.execute(
                  sql`grant execute on function ${sql.raw(signature)} to ${roleIdentifier}`,
                  'objects',
                ),
              { concurrency: 1, discard: true },
            );
          }),
        )
        .pipe(Effect.mapError((cause) => unavailable('Unable to establish the isolated Core runtime contract', cause)));
    });
    const runCompositionOperation = Effect.fn('IsolatedNativeDatabase.boundCompositionOperation')(
      function* runCompositionOperation<Result, Failure>(
        operation: (transaction: CoreTransaction, revision: string) => Effect.Effect<Result, Failure>,
        replacement = false,
      ) {
        const revision = managedInitialRevision;
        if (
          revision === undefined ||
          (replacementEnabled &&
            ((yield* Ref.get(controllerClosed)) ||
              (!replacement && (yield* Ref.get(replacementState)) !== 'unused'))) ||
          !databaseName.startsWith(prefix) ||
          databaseName === source.admin.database ||
          databaseName === source.runtime.database ||
          connections.admin.database !== databaseName ||
          connections.runtime.database !== databaseName
        ) {
          return yield* unavailable(
            'Composition controls require this scope’s created database and initial publication',
          );
        }
        return yield* clone.executor
          .transaction(
            Effect.fn('IsolatedNativeDatabase.controlInitialComposition')(
              function* controlInitialComposition(transaction) {
                yield* lockApplicationCompositionPublication(transaction);
                const [identity] = yield* transaction.execute<{ readonly owned: boolean }>(
                  sql`select
              current_database() = ${databaseName} and
              exists(select 1 from pg_database where datname=current_database()
                and pg_get_userbyid(datdba)=${connections.admin.user}) as owned`,
                  'objects',
                );
                if (identity?.owned !== true) {
                  return yield* unavailable('Composition controls cannot target a source or unowned database');
                }
                const [authority] = yield* transaction
                  .select({
                    revision: applicationCompositionAuthority.revision,
                    unexpired: sql<boolean>`${applicationCompositionAuthority.validUntil} > clock_timestamp()`,
                  })
                  .from(applicationCompositionAuthority)
                  .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
                if (authority?.revision !== revision || !authority.unexpired) {
                  return yield* unavailable(
                    'Composition controls cannot target a source database or foreign/expired revision',
                  );
                }
                return yield* operation(transaction, revision);
              },
            ),
          )
          .pipe(Effect.mapError((cause) => unavailable('Unable to control this isolated initial composition', cause)));
      },
    );
    const renewObservation = Effect.fn('IsolatedNativeDatabase.renewObservation')(function* renewObservation(
      candidate: ActiveApplicationCompositionSnapshot,
    ) {
      return yield* observationRenewal.withPermit(
        Effect.gen(function* renewOwnedObservation() {
          const previousObservedAt = latestObservationAt;
          if (
            retainedOriginalEnabled ||
            nativeOwnedIdentity === undefined ||
            previousObservedAt === undefined ||
            (yield* Ref.get(controllerClosed))
          ) {
            return yield* unavailable('Observation renewal requires a live owned non-retained test controller');
          }
          const approved = yield* validateActiveApplicationCompositionSnapshot(candidate).pipe(
            Effect.mapError((cause) => unavailable('Invalid isolated observation renewal', cause)),
          );
          const renewed = yield* runCompositionOperation(
            Effect.fn('IsolatedNativeDatabase.publishOwnedObservation')(
              function* publishOwnedObservation(transaction, revision) {
                const [identity] = yield* transaction.execute<{ readonly owned: boolean }>(
                  sql`select
                current_database()=${ownedBoundary.database} and d.oid::text=${nativeOwnedIdentity.databaseOid}
                and current_user=${ownedBoundary.adminUser} and session_user=${ownedBoundary.adminUser}
                and pg_get_userbyid(d.datdba)=${ownedBoundary.adminUser}
                and r.oid::text=${nativeOwnedIdentity.runtimeRoleOid} and not r.rolsuper and not r.rolbypassrls
                and inet_server_addr()::text is not distinct from ${nativeOwnedIdentity.serverAddress}
                and inet_server_port() is not distinct from ${nativeOwnedIdentity.serverPort} as owned
                from pg_database d cross join pg_roles r
                where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
                  'objects',
                );
                if (identity?.owned !== true) {
                  return yield* unavailable('Observation renewal cannot target a foreign database, role or endpoint');
                }
                const [current] = yield* transaction
                  .select({
                    admission: applicationCompositionAuthority.durableWorkAdmission,
                    phase: applicationCompositionAuthority.phase,
                    revision: applicationCompositionAuthority.revision,
                    validUntil: applicationCompositionAuthority.validUntil,
                  })
                  .from(applicationCompositionAuthority)
                  .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
                if (
                  (yield* Ref.get(controllerClosed)) ||
                  current === undefined ||
                  current.revision !== revision ||
                  approved.composition.revision !== revision ||
                  DateTime.toEpochMillis(approved.observedAt) <= previousObservedAt ||
                  DateTime.toEpochMillis(approved.validUntil) <= current.validUntil.getTime()
                ) {
                  return yield* unavailable(
                    'Observation renewal requires the exact owned original revision and strictly later observation times',
                  );
                }
                yield* publishApplicationCompositionAuthority(transaction, approved);
                const [after] = yield* transaction
                  .select({
                    admission: applicationCompositionAuthority.durableWorkAdmission,
                    phase: applicationCompositionAuthority.phase,
                    revision: applicationCompositionAuthority.revision,
                    validUntil: applicationCompositionAuthority.validUntil,
                  })
                  .from(applicationCompositionAuthority)
                  .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
                if (
                  after?.revision !== revision ||
                  after.phase !== current.phase ||
                  after.admission !== current.admission ||
                  after.validUntil.getTime() !== DateTime.toEpochMillis(approved.validUntil)
                ) {
                  return yield* unavailable('Observation renewal changed authority identity or admission state');
                }
                return approved;
              },
            ),
          );
          latestObservationAt = DateTime.toEpochMillis(renewed.observedAt);
          return renewed;
        }),
      );
    });
    const observeComposition = Effect.fn('IsolatedNativeDatabase.observeInitialComposition')(
      function* observeComposition(transaction: CoreTransaction, revision: string) {
        const [authority] = yield* transaction
          .select({
            durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
            phase: applicationCompositionAuthority.phase,
          })
          .from(applicationCompositionAuthority)
          .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
        if (authority === undefined) {
          return yield* unavailable('The isolated initial composition is unavailable');
        }
        const work = yield* transaction
          .select({
            originalRevision: applicationCompositionDurableWork.originalRevision,
            ownerModuleKey: applicationCompositionDurableWork.ownerModuleKey,
            workId: applicationCompositionDurableWork.workId,
          })
          .from(applicationCompositionDurableWork)
          .where(eq(applicationCompositionDurableWork.originalRevision, revision))
          .orderBy(asc(applicationCompositionDurableWork.ownerModuleKey), asc(applicationCompositionDurableWork.workId))
          .limit(26);
        return Object.freeze({
          durableWorkAdmission: authority.durableWorkAdmission,
          hasMoreDurableWork: work.length > 25,
          pendingDurableWork: Object.freeze(work.slice(0, 25).map((item) => Object.freeze(item))),
          phase: authority.phase,
          revision,
        });
      },
    );
    // TEST-1258 only: bounded original proof, never a history or a mutation capability.
    const observeRetainedOriginal = Effect.fn('IsolatedNativeDatabase.observeRetainedOriginal')(
      function* observeRetainedOriginal() {
        const originalRevision = managedInitialRevision;
        const validUntilEpochMilliseconds = managedInitialValidUntil;
        if (
          !retainedOriginalEnabled ||
          originalRevision === undefined ||
          validUntilEpochMilliseconds === undefined ||
          nativeOwnedIdentity === undefined ||
          (yield* Ref.get(controllerClosed)) ||
          !databaseName.startsWith(prefix) ||
          databaseName === source.admin.database ||
          databaseName === source.runtime.database ||
          connections.admin.database !== databaseName ||
          connections.runtime.database !== databaseName
        ) {
          return yield* unavailable(
            'Retained observation requires the exact live TEST-1258 scope and initial publication',
          );
        }
        return yield* clone.executor
          .transaction(
            Effect.fn('IsolatedNativeDatabase.readOwnedOriginal')(function* readOwnedOriginal(transaction) {
              yield* lockApplicationCompositionPublication(transaction);
              // Physical identity and PostgreSQL wall clock cannot be expressed by a table query alone.
              const [identity] = yield* transaction.execute<{
                readonly observedAtEpochMilliseconds: number;
                readonly owned: boolean;
              }>(
                sql`select
                current_database()=${ownedBoundary.database} and d.oid::text=${nativeOwnedIdentity.databaseOid}
                and current_user=${ownedBoundary.adminUser} and session_user=${ownedBoundary.adminUser}
                and pg_get_userbyid(d.datdba)=${ownedBoundary.adminUser}
                and r.oid::text=${nativeOwnedIdentity.runtimeRoleOid} and not r.rolsuper and not r.rolbypassrls
                and inet_server_addr()::text is not distinct from ${nativeOwnedIdentity.serverAddress}
                and inet_server_port() is not distinct from ${nativeOwnedIdentity.serverPort} as owned,
                floor(extract(epoch from clock_timestamp()) * 1000)::float8 as "observedAtEpochMilliseconds"
                from pg_database d cross join pg_roles r
                where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
                'objects',
              );
              if (identity?.owned !== true) {
                return yield* unavailable('Retained observation cannot target a foreign database, role or endpoint');
              }
              const [current] = yield* transaction
                .select({
                  durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
                  phase: applicationCompositionAuthority.phase,
                  revision: applicationCompositionAuthority.revision,
                  validUntil: applicationCompositionAuthority.validUntil,
                })
                .from(applicationCompositionAuthority)
                .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
              const replacementRevision = yield* Ref.get(retainedReplacementRevision);
              if (
                current === undefined ||
                (current.revision === originalRevision
                  ? current.validUntil.getTime() !== validUntilEpochMilliseconds || replacementRevision !== null
                  : current.revision !== replacementRevision || (yield* Ref.get(replacementState)) !== 'published')
              ) {
                return yield* unavailable(
                  'Retained observation requires the exact original or this scope’s published replacement',
                );
              }
              const work = yield* transaction
                .select({
                  originalRevision: applicationCompositionDurableWork.originalRevision,
                  ownerModuleKey: applicationCompositionDurableWork.ownerModuleKey,
                  workId: applicationCompositionDurableWork.workId,
                })
                .from(applicationCompositionDurableWork)
                .where(eq(applicationCompositionDurableWork.originalRevision, originalRevision))
                .orderBy(
                  asc(applicationCompositionDurableWork.ownerModuleKey),
                  asc(applicationCompositionDurableWork.workId),
                )
                .limit(26);
              return Object.freeze({
                currentRevision: current.revision,
                durableWorkAdmission:
                  current.revision === originalRevision ? current.durableWorkAdmission : ('closed' as const),
                hasMoreDurableWork: work.length > 25,
                observedAtEpochMilliseconds: identity.observedAtEpochMilliseconds,
                originalRevision,
                pendingDurableWork: Object.freeze(work.slice(0, 25).map((item) => Object.freeze(item))),
                phase: current.revision === originalRevision ? current.phase : ('draining' as const),
                unexpired: identity.observedAtEpochMilliseconds < validUntilEpochMilliseconds,
                validUntilEpochMilliseconds,
              });
            }),
          )
          .pipe(Effect.mapError((cause) => unavailable('Unable to observe this isolated original composition', cause)));
      },
    );
    // Dedicated one-shot TEST transition. The original controller never follows the replacement revision.
    const publishReplacement = Effect.fn('IsolatedNativeDatabase.publishReplacement')(function* publishReplacement(
      candidate: ActiveApplicationCompositionSnapshot,
    ) {
      const initialObservedAt = managedInitialObservedAt;
      if (
        !replacementEnabled ||
        nativeOwnedIdentity === undefined ||
        initialObservedAt === undefined ||
        (yield* Ref.get(controllerClosed))
      ) {
        return yield* unavailable('Replacement requires this dedicated live isolated scope');
      }
      const approved = yield* validateActiveApplicationCompositionSnapshot(candidate).pipe(
        Effect.mapError((cause) => unavailable('Invalid isolated replacement composition', cause)),
      );
      const claimed = yield* Ref.modify(replacementState, (state) =>
        state === 'unused' ? [true, 'pending' as const] : [false, state],
      );
      if (!claimed) {
        return yield* unavailable('This isolated replacement attempt has already been consumed');
      }
      return yield* runCompositionOperation(
        Effect.fn('IsolatedNativeDatabase.publishOwnedReplacement')(
          function* publishOwnedReplacement(transaction, revision) {
            const [identity] = yield* transaction.execute<{ readonly owned: boolean }>(
              sql`select
            current_database()=${ownedBoundary.database} and d.oid::text=${nativeOwnedIdentity.databaseOid}
            and current_user=${ownedBoundary.adminUser} and session_user=${ownedBoundary.adminUser}
            and pg_get_userbyid(d.datdba)=${ownedBoundary.adminUser}
            and r.oid::text=${nativeOwnedIdentity.runtimeRoleOid} and not r.rolsuper and not r.rolbypassrls
            and inet_server_addr()::text is not distinct from ${nativeOwnedIdentity.serverAddress}
            and inet_server_port() is not distinct from ${nativeOwnedIdentity.serverPort} as owned
            from pg_database d cross join pg_roles r
            where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
              'objects',
            );
            if (
              identity?.owned !== true ||
              !ownedBoundary.database.startsWith(prefix) ||
              ownedBoundary.database === ownedBoundary.sourceAdminDatabase ||
              ownedBoundary.database === ownedBoundary.sourceRuntimeDatabase
            ) {
              return yield* unavailable('Replacement cannot target a source or foreign database, role or endpoint');
            }
            const [current] = yield* transaction
              .select({
                admission: applicationCompositionAuthority.durableWorkAdmission,
                phase: applicationCompositionAuthority.phase,
                validUntil: applicationCompositionAuthority.validUntil,
              })
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            if (
              current === undefined ||
              current.phase !== 'draining' ||
              current.admission !== 'closed' ||
              (retainedOriginalEnabled && current.validUntil.getTime() !== managedInitialValidUntil) ||
              approved.composition.revision === revision ||
              DateTime.toEpochMillis(approved.observedAt) <= initialObservedAt ||
              DateTime.toEpochMillis(approved.validUntil) <= current.validUntil.getTime()
            ) {
              return yield* unavailable(
                'Replacement requires the exact closed draining initial revision and newer freshness',
              );
            }
            // The real publisher independently validates the catalog and all native durable/Outbox debt.
            yield* publishApplicationCompositionAuthority(transaction, approved);
            const [published] = yield* transaction
              .select({
                durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
                phase: applicationCompositionAuthority.phase,
                revision: applicationCompositionAuthority.revision,
              })
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            if (
              published?.revision !== approved.composition.revision ||
              published.phase !== 'active' ||
              published.durableWorkAdmission !== 'open'
            ) {
              return yield* unavailable('Replacement did not establish the exact new active authority');
            }
            return Object.freeze({ ...published });
          },
        ),
        true,
      ).pipe(
        Effect.tap(() =>
          retainedOriginalEnabled
            ? Ref.set(retainedReplacementRevision, approved.composition.revision).pipe(
                Effect.andThen(Ref.set(replacementState, 'published')),
              )
            : Ref.set(replacementState, 'published'),
        ),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Ref.set(replacementState, 'failed') : Effect.void)),
      );
    });
    /** #1290's disposable clone only; reproduces the exact SQL privileges needed by its real owner routines. */
    const prepareAssortmentAuthorizationRuntime = Effect.fn(
      'IsolatedNativeDatabase.prepareAssortmentAuthorizationRuntime',
    )(function* prepareAssortmentAuthorizationRuntime() {
      if (
        !assortmentRuntimeEnabled ||
        (yield* Ref.get(controllerClosed)) ||
        nativeOwnedIdentity === undefined ||
        !databaseName.startsWith(prefix) ||
        databaseName === source.admin.database ||
        databaseName === source.runtime.database ||
        connections.admin.database !== databaseName ||
        connections.runtime.database !== databaseName
      ) {
        return yield* unavailable('Assortment test privileges require this scope’s fresh #1290 schema-only clone');
      }
      const roleIdentifier = sql.identifier(ownedBoundary.runtimeUser);
      return yield* clone.executor
        .transaction(
          Effect.fn('IsolatedNativeDatabase.provisionAssortmentAuthorizationRuntime')(
            function* provisionAssortmentAuthorizationRuntime(transaction) {
              const [identity] = yield* transaction.execute<{ readonly owned: boolean }>(
                sql`select
              current_database()=${ownedBoundary.database} and current_user=${ownedBoundary.adminUser}
              and d.oid::text=${nativeOwnedIdentity.databaseOid} and r.oid::text=${nativeOwnedIdentity.runtimeRoleOid}
              and not r.rolsuper and not r.rolbypassrls
              and inet_server_addr()::text is not distinct from ${nativeOwnedIdentity.serverAddress}
              and inet_server_port() is not distinct from ${nativeOwnedIdentity.serverPort} as owned
              from pg_database d cross join pg_roles r
              where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
                'objects',
              );
              if (identity?.owned !== true) {
                return yield* unavailable(
                  'Assortment test privileges cannot target a foreign database, role or endpoint',
                );
              }
              yield* transaction.execute(
                sql`grant select,insert on table
              assortment.assortment_stable_rules,
              assortment.assortment_rule_revisions,
              assortment.assortment_rule_retirement_facts,
              assortment.assortment_applicability_bindings to ${roleIdentifier}`,
                'objects',
              );
              yield* transaction.execute(
                sql`grant select on table assortment.assortment_applicability_binding_end_facts to ${roleIdentifier}`,
                'objects',
              );
              // PostgreSQL SELECT FOR UPDATE needs an UPDATE privilege; existing immutable triggers still prohibit owner-row mutation.
              return yield* transaction
                .execute(
                  sql`grant update(stable_rule_id) on table assortment.assortment_stable_rules to ${roleIdentifier}`,
                  'objects',
                )
                .pipe(Effect.asVoid);
            },
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            unavailable('Unable to establish exact isolated Assortment test privileges', cause),
          ),
        );
    });
    const composition = Object.freeze({
      closeAdmission: () => runCompositionOperation(closeApplicationCompositionDurableAdmission),
      drain: () => runCompositionOperation(drainApplicationCompositionAuthority),
      observe: () => runCompositionOperation(observeComposition),
      observeRetainedOriginal,
      publishReplacement,
      renewObservation,
      // A test database's next release ships Core's own workers only.
      seal: () =>
        runCompositionOperation((transaction, revision) =>
          sealApplicationCompositionAuthority(transaction, revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
        ),
    });
    const restoreCoreMigrationJournal = Effect.fn('IsolatedNativeDatabase.restoreCoreMigrationJournal')(
      function* restoreCoreMigrationJournal() {
        if (input.mode !== schemaOnly) {
          return yield* unavailable('Migration receipt restoration requires a schema-only clone');
        }
        // Immutable migration metadata only, in the source ledger's order, which the convergence planner
        // reads by id. Business rows, authority and trust material remain local to the clone; the source is
        // never mutated.
        const migrations = yield* admin.executor.execute<{
          readonly hash: string;
          readonly name: string;
          readonly version: string;
        }>(
          sql`select hash,name,created_at::text as version
            from drizzle.__drizzle_migrations_core order by id`,
          'objects',
        );
        if (migrations.length === 0) {
          return yield* unavailable('The source has no committed Core migration receipts');
        }
        return yield* clone.executor
          .execute(
            sql`insert into drizzle.__drizzle_migrations_core (hash,name,created_at) values ${sql.join(
              migrations.map((migration) => sql`(${migration.hash},${migration.name},${migration.version}::bigint)`),
              sql`,`,
            )}`,
            'objects',
          )
          .pipe(Effect.asVoid);
      },
    );
    // Only this scope's new database is reachable; no administrative executor escapes.
    const fixture = {
      composition,
      connections: connections satisfies DatabaseConnectionPair,
      migrateCoreSchema,
      prepareAssortmentAuthorizationRuntime,
      publishInitialComposition,
      restoreCoreMigrationJournal,
    };
    const verifyOwnership = Effect.fn('IsolatedNativeDatabase.verifyOwnedFixture')(function* verifyOwnedFixture(
      expected: OwnedNativeDatabaseExpectation,
    ) {
      if (
        nativeOwnedIdentity === undefined ||
        (yield* Ref.get(controllerClosed)) ||
        Redacted.value(expected.adminConnectionString) !== connections.admin.connectionString ||
        (expected.runtimeConnectionString !== undefined &&
          Redacted.value(expected.runtimeConnectionString) !== connections.runtime.connectionString) ||
        (expected.purpose !== undefined && expected.purpose !== ownedPurpose)
      ) {
        return yield* unavailable('The live isolated fixture does not match the expected owned database');
      }
      const [identity] = yield* clone.executor
        .execute<{ readonly owned: boolean }>(
          sql`select
          current_database()=${ownedBoundary.database} and d.oid::text=${nativeOwnedIdentity.databaseOid}
          and current_user=${ownedBoundary.adminUser} and session_user=${ownedBoundary.adminUser}
          and pg_get_userbyid(d.datdba)=${ownedBoundary.adminUser}
          and r.oid::text=${nativeOwnedIdentity.runtimeRoleOid} and not r.rolsuper and not r.rolbypassrls
          and inet_server_addr()::text is not distinct from ${nativeOwnedIdentity.serverAddress}
          and inet_server_port() is not distinct from ${nativeOwnedIdentity.serverPort} as owned
          from pg_database d cross join pg_roles r
          where d.datname=current_database() and r.rolname=${ownedBoundary.runtimeUser}`,
          'objects',
        )
        .pipe(Effect.mapError((cause) => unavailable('Unable to verify the isolated database ownership', cause)));
      if (identity?.owned !== true || (yield* Ref.get(controllerClosed))) {
        return yield* unavailable('The isolated database identity or live ownership has changed');
      }
      return yield* Effect.void;
    });
    attachOwnedNativeFixtureLease(fixture, verifyOwnership);
    return Object.freeze(fixture);
  },
);

export type OwnedNativeDatabaseFixture = Effect.Success<ReturnType<typeof makeIsolatedNativeDatabaseFixture>>;
