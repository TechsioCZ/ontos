/// <reference types="node" />
/* oxlint-disable sonarjs/no-duplicate-string -- The governed topology validator requires the literal Drizzle config name beside every ordered owner migration; expires: 2027-03-01. */

import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Cause, Config, Console, Duration, Effect, FileSystem, Layer, Option, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { assertPortalWriter, migrateNativeOwner } from './application-migration-native-owner.mts';
import {
  checkOwnerMigrationFolder,
  OwnerMigrationPlanner,
  OwnerMigrationPlannerLive,
} from './application-migration-pending.mts';
import { assertMigrationVerificationOnly, prepareApplicationMigrationPlan } from './application-migration-runtime.mts';
import { timedBootStage } from './zerops/boot-stage-timing.mts';
import { loadOptionalCommercePortalAuthDatabaseConfig } from '../verticals/commerce-customer-context/scripts/portal-auth-database-config.mts';

const appDirectory = fileURLToPath(new URL('../', import.meta.url));
const { spawn } = process.getBuiltinModule('node:child_process');
const migratorPort = Config.Int('MIGRATOR_PORT').pipe(Config.withDefault(8080));
/** How long the read-only access catalog check may take before the release goes on without its verdict. */
const ACCESS_CATALOG_CHECK_BUDGET = Duration.minutes(5);
// The app host runs the same chain once before it publishes; the standalone migrator stays up for readiness.
const verifyOnly = Config.Boolean('MIGRATOR_VERIFY_ONLY').pipe(Config.withDefault(false));
const migrationAttempt = Config.Redacted('ONTOS_MIGRATION_ATTEMPT').pipe(Effect.map(Redacted.value));
const migrateOnce = Config.Boolean('MIGRATOR_ONCE').pipe(Config.withDefault(false));

class MigratorError extends Error {
  /**
   * @param {string} message - Description of the failed migrator operation.
   * @param {unknown} [cause] - Underlying platform failure, when available.
   */
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'MigratorError';
  }
}

/** How long a stopped child may take to finish before it is killed: a projection under way runs to its end. */
const CHILD_STOP_GRACE = Duration.minutes(2);

/**
 * Stops a child that is still running: SIGTERM, then wait for it to exit, and SIGKILL only once the grace is spent.
 * A child that turns SIGTERM into an interrupt finishes the work under way before it exits, so nothing it holds is
 * left half done by a child stopped for time.
 * @param {ReturnType<typeof spawn>} child - Child process owned by the Effect scope.
 */
const stopChild = (child) =>
  Effect.callback((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void);
      return Effect.void;
    }
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
    }, Duration.toMillis(CHILD_STOP_GRACE));
    const onExit = () => {
      clearTimeout(killer);
      resume(Effect.void);
    };
    child.once('exit', onExit);
    child.kill('SIGTERM');
    return Effect.sync(() => {
      clearTimeout(killer);
      child.off('exit', onExit);
    });
  });

const run = Effect.fn('run')(
  /**
   * @param {string} command - Executable to start.
   * @param {readonly string[]} commandArguments - Arguments passed to the executable.
   * @param {string} cwd - Working directory for the child process.
   * @yields {unknown} Effect instructions interpreted by `Effect.fn`.
   */
  function* runEffect(command, commandArguments, cwd = appDirectory) {
    const child = yield* Effect.acquireRelease(
      Effect.try({
        catch: (cause) => new MigratorError(`${command} failed to start`, cause),
        try: () => spawn(command, commandArguments, { cwd, stdio: 'inherit' }),
      }),
      stopChild,
    );

    yield* Effect.callback(
      /** @param {(exit: Effect.Effect<void, MigratorError>) => void} resume - Resume the waiting fiber with the host outcome. */
      (resume) => {
        /** @param {Error} cause - Host operation failure. */
        const onError = (cause) => {
          resume(Effect.fail(new MigratorError(`${command} failed while running`, cause)));
        };
        /**
         * @param {number | null} code - Numeric process exit code.
         * @param {NodeJS.Signals | null} signal - Signal that terminated the process.
         */
        const onExit = (code, signal) => {
          if (code === 0) {
            resume(Effect.void);
            return;
          }
          const outcome = signal ?? `code ${String(code)}`;
          resume(Effect.fail(new MigratorError(`${command} exited with ${outcome}`)));
        };

        child.once('error', onError);
        child.once('exit', onExit);
        return Effect.sync(() => {
          child.off('error', onError);
          child.off('exit', onExit);
        });
      },
    );
  },
);

/**
 * @param {string} relativePath - Application-relative script path.
 * @param {readonly string[]} [scriptArguments] - Arguments after the script path.
 */
const runAppScript = (relativePath, scriptArguments = []) =>
  run(process.execPath, [path.join(appDirectory, relativePath), ...scriptArguments]);

/** @param {'core' | 'party'} owner - Reviewed owner whose histories converge as one ordered group. */
const migrateConvergentOwner = (owner) =>
  run(process.execPath, [path.join(appDirectory, 'scripts/migration-convergence-cli.mts'), owner, '--release']);

/**
 * Skip only a verified current journal. All writes use the owner’s fenced PostgreSQL session.
 * @param {string} relativeDirectory - Application-relative package directory.
 * @param {string} config - Drizzle configuration filename.
 */
const migrate = (relativeDirectory, config) =>
  Effect.gen(function* migrateOwner() {
    const owner = `${relativeDirectory} (${config})`;
    const decision = yield* (yield* OwnerMigrationPlanner).decide(relativeDirectory, config);
    if (decision.nothingToApply) {
      return yield* Console.log(`[migrator] ${owner}: ${decision.reason}; drizzle-kit not started`);
    }
    yield* Console.log(`[migrator] ${owner}: ${decision.reason}; running fenced migration`);
    yield* migrateNativeOwner(path.join(appDirectory, relativeDirectory), config, yield* migrationAttempt);
    const applied = decision.pending.length > 0 ? `applied ${String(decision.pending.length)}` : 'migrate finished';
    return yield* Console.log(`[migrator] ${owner}: ${applied}`);
  });

/** @param {ReturnType<typeof createServer>} server - Readiness server owned by the Effect scope. */
const closeServer = (server) =>
  Effect.callback((resume) => {
    if (!server.listening) {
      resume(Effect.void);
      return;
    }
    server.close(() => resume(Effect.void));
  });

const serveReadiness = Effect.fn('serveReadiness')(
  /**
   * @param {number} port - Port used by the readiness server.
   * @yields {unknown} Effect instructions interpreted by `Effect.fn`.
   */
  function* serveReadinessEffect(port) {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createServer((request, response) => {
          if (request.url === '/ready') {
            response.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
            });
            response.end('ready\n');
            return;
          }
          response.writeHead(404).end();
        }),
      ),
      closeServer,
    );

    yield* Effect.callback(
      /** @param {(exit: Effect.Effect<void, MigratorError>) => void} resume - Resume the waiting fiber with the host outcome. */
      (resume) => {
        /** @param {Error} cause - Host operation failure. */
        const onError = (cause) =>
          resume(Effect.fail(new MigratorError('The migration readiness server failed', cause)));
        const onListening = () => {
          console.log(`Migration verification complete; readiness listening on port ${String(port)}`);
        };
        const onSignal = () => resume(Effect.void);

        server.once('error', onError);
        server.once('listening', onListening);
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        server.listen(port, '0.0.0.0');

        return Effect.sync(() => {
          server.off('error', onError);
          server.off('listening', onListening);
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
        });
      },
    );
  },
);

/**
 * The access catalog release is deliberately not published here (#1553, #2249). The migrator runs before the
 * application serves, and an instance of the previous build cannot read the items a release records: publication is
 * the last step of a promotion, run once every instance serves the new build (docs/architecture/DEPLOYMENT.md, Access
 * catalog release). Read-only, this only says whether that step is owed for the approved Composition revision of this
 * moment, so a forgotten one shows in the migrator's log. The check prints that revision; it may still be the
 * predecessor of this build. It never fails the release, and it is bounded, so an unreachable source never holds a
 * deployment.
 */
const checkAccessCatalogPublication = Effect.scoped(
  runAppScript('scripts/authorization-catalog-publish.mts', ['--check', '--keep-superseded']),
).pipe(
  Effect.timeoutOrElse({
    duration: ACCESS_CATALOG_CHECK_BUDGET,
    orElse: () => Effect.fail(new MigratorError('the access catalog check exceeded its time budget')),
  }),
  // Timed before the verdict is logged, so a failed or overrun check logs `outcome=failed`.
  timedBootStage('migrator.access-catalog-check'),
  Effect.matchEffect({
    onFailure: () =>
      Effect.logWarning(
        'Access catalog release publication is pending or could not be checked. After every instance serves this build, run on this service: cd app && PATH="$PWD/.zerops/node/bin:$PATH" node scripts/authorization-catalog-publish.mts --keep-superseded --application-live . If the output names capabilities the kept release leaves unpublished: during an application rollback, publish nothing and recover forward; for a deliberate removal or change, run without --keep-superseded',
      ),
    onSuccess: () =>
      Effect.logInfo(
        'Access catalog check passed for the approved Composition revision named above; its verdict says whether the release matches it or was only kept. A build that revision does not approve was not checked: after every instance serves this build, repeat on this service: cd app && PATH="$PWD/.zerops/node/bin:$PATH" node scripts/authorization-catalog-publish.mts --check --keep-superseded',
      ),
  }),
);

const ownerMigrations = Effect.gen(function* ownerMigrationsEffect() {
  yield* migrateConvergentOwner('core');
  yield* migrate('apps/shell-super-app', 'drizzle.auth.config.ts');
  yield* migrateConvergentOwner('party');
  yield* migrate('verticals/payment-term-catalog', 'drizzle.config.ts');
  yield* migrate('verticals/availability', 'drizzle.config.ts');
  yield* migrate('verticals/price-group-catalog', 'drizzle.config.ts');
  yield* migrate('verticals/assortment', 'drizzle.config.ts');
  yield* migrate('verticals/commerce-customer-context', 'drizzle.config.ts');
  yield* migrate('verticals/commerce-market-catalog', 'drizzle.config.ts');
  yield* migrate('verticals/catalog', 'drizzle.config.ts');
  yield* migrate('verticals/inventory', 'drizzle.config.ts');
  yield* migrate('verticals/pricing', 'drizzle.config.ts');
  yield* migrate('verticals/privacy', 'drizzle.config.ts');
  yield* migrate('verticals/storefront-registry', 'drizzle.config.ts');
  yield* migrate('verticals/tax', 'drizzle.config.ts');
  // <generated-vertical-provider-migrations>
  yield* migrate('verticals/property-portfolio', 'drizzle.config.ts');
  yield* migrate('verticals/property-leasing', 'drizzle.config.ts');
  yield* migrate('verticals/legal-agreements', 'drizzle.config.ts');
  yield* migrate('verticals/work-tasks', 'drizzle.config.ts');
  yield* migrate('verticals/workforce', 'drizzle.config.ts');
  yield* migrate('verticals/tagging', 'drizzle.config.ts');
  yield* migrate('verticals/sales-pipeline', 'drizzle.config.ts');
  yield* migrate('verticals/merchandise', 'drizzle.config.ts');
  yield* migrate('verticals/facility-operations', 'drizzle.config.ts');
  yield* migrate('verticals/sales-insights', 'drizzle.config.ts');
  yield* migrate('verticals/finance-billing', 'drizzle.config.ts');
  yield* migrate('verticals/crm-activities', 'drizzle.config.ts');
  yield* migrate('verticals/crm', 'drizzle.config.ts');
  yield* migrate('verticals/projects', 'drizzle.config.ts');
  yield* migrate('verticals/commerce-cart', 'drizzle.config.ts');
  yield* migrate('verticals/commerce-order', 'drizzle.config.ts');
  yield* migrate('verticals/payment', 'drizzle.config.ts');
  yield* migrate('verticals/promotion', 'drizzle.config.ts');
  yield* migrate('verticals/symmy-integration', 'drizzle.config.ts');
  yield* migrate('verticals/communications', 'drizzle.config.ts');
  yield* migrate('verticals/content', 'drizzle.config.ts');
  yield* migrate('verticals/commerce-search', 'drizzle.config.ts');
  yield* migrate('verticals/channel-publication', 'drizzle.config.ts');
  // </generated-vertical-provider-migrations>
  return yield* Effect.void;
});

// A same-revision restart has no replacement to publish. Prove the native journals instead of running any DDL.
const verifyJournals = Effect.gen(function* verifyJournalsEffect() {
  const portal = yield* loadOptionalCommercePortalAuthDatabaseConfig();
  const { plan, streams } = yield* prepareApplicationMigrationPlan({
    mode: 'all',
    owners: Option.isSome(portal)
      ? [{ migrate: true, ownerId: 'commerce-customer-context-portal-auth', verify: true }]
      : [],
  });
  yield* assertMigrationVerificationOnly(plan);
  const fs = yield* FileSystem.FileSystem;
  for (const stream of streams) {
    const refusal = yield* checkOwnerMigrationFolder(
      fs,
      path.join(appDirectory, stream.directory),
      path.join(appDirectory, stream.migrationDirectory),
    );
    if (Option.isSome(refusal)) {
      return yield* Effect.fail(new MigratorError(`${stream.ownerId}: ${refusal.value}`));
    }
  }
  if (Option.isSome(portal)) {
    yield* runAppScript('verticals/commerce-customer-context/scripts/verify-portal-auth-db-schema.mts');
  }
  return yield* Effect.void;
});

/** Role bootstrap, every owner's migrations, the role bootstrap again on the application database. */
const migrations = Effect.gen(function* migrationsEffect() {
  if (yield* verifyOnly) {
    if (Option.isSome(yield* Config.option(Config.Redacted('ONTOS_MIGRATION_ATTEMPT')))) {
      return yield* Effect.fail(new MigratorError('Verification refuses a migration writer attempt'));
    }
    return yield* verifyJournals;
  }
  // Validate the optional owner's complete configuration before any migration writes.
  const portalAuthDatabase = yield* loadOptionalCommercePortalAuthDatabaseConfig();
  if (Option.isSome(portalAuthDatabase)) {
    yield* assertPortalWriter(
      path.join(appDirectory, 'verticals/commerce-customer-context'),
      portalAuthDatabase.value.admin.connectionString,
      yield* migrationAttempt,
    );
  }
  if (!/^[0-9a-f]{32}$/u.test(yield* migrationAttempt)) {
    return yield* Effect.fail(new MigratorError('A host migration attempt is required for release writes'));
  }
  yield* runAppScript('scripts/postgres/bootstrap-spicedb-database.mts', ['--release']).pipe(
    timedBootStage('migrator.spicedb-database-bootstrap'),
  );
  yield* runAppScript('scripts/postgres/bootstrap-runtime-role.mts', ['--release']).pipe(
    timedBootStage('migrator.runtime-role'),
  );
  yield* ownerMigrations.pipe(timedBootStage('migrator.owner-migrations'));
  yield* runAppScript('scripts/postgres/bootstrap-runtime-role.mts', ['--release']).pipe(
    timedBootStage('migrator.runtime-role-after-migrations'),
  );
  if (Option.isSome(portalAuthDatabase)) {
    yield* Effect.gen(function* portalAuthDatabaseEffect() {
      yield* migrate('verticals/commerce-customer-context', 'drizzle.portal-auth.config.ts');
      yield* runAppScript('verticals/commerce-customer-context/scripts/bootstrap-portal-auth-runtime-role.mts', [
        '--release',
      ]);
      yield* runAppScript('verticals/commerce-customer-context/scripts/verify-portal-auth-db-schema.mts');
    }).pipe(timedBootStage('migrator.portal-auth'));
  }
  return yield* Effect.void;
});

/**
 * Owner schema verifiers at once on stage. Each is one Node process with one or two admin connections for read-only
 * catalog queries, so six add at most twelve connections to db18 (150 slots) while the old release still serves from
 * its pools of six per process and role, and about 1 GiB of short-lived processes beside the starting owners.
 */
const OWNER_VERIFIER_CONCURRENCY = 6;

/**
 * Serial: every owner's schema is verified, the staff search release step provisions every Tenant's staff units, and
 * only then is the access catalog publication checked. A schema that fails its check stops the boot.
 */
const verificationAndReleaseCheck = Effect.gen(function* verificationAndReleaseCheckEffect() {
  yield* runAppScript('scripts/verify-application-db-schema.mts', [
    '--concurrency',
    String(OWNER_VERIFIER_CONCURRENCY),
  ]).pipe(timedBootStage('migrator.schema-verification'));
  if (yield* verifyOnly) {
    return yield* Effect.void;
  }
  // The release step: every Tenant's OntOS Search staff units follow this release's own composition before its owners
  // take traffic. It is idempotent and fails the deploy when a Tenant cannot be reconciled. Access follows only after
  // live publication.
  yield* runAppScript('scripts/release-staff-search.mts', ['--release']).pipe(
    timedBootStage('migrator.release-staff-search'),
  );
  return yield* checkAccessCatalogPublication;
});

const main = Effect.scoped(
  Effect.gen(function* migratorEffect() {
    yield* Effect.andThen(migrations, verificationAndReleaseCheck).pipe(timedBootStage('migrator.total'));
    if (!(yield* migrateOnce)) {
      yield* serveReadiness(yield* migratorPort);
    }
  }),
);

/**
 * The migrator process's services, provided once at its executable edge. The planner opens its evidence connection with
 * the platform services, so they are provided to it and kept for the migrator's own child processes.
 */
const MigratorLive = OwnerMigrationPlannerLive(appDirectory).pipe(
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(NodeServices.layer),
);

// SIGTERM (a container stop) interrupts the migrator instead of killing it, so its running child is stopped
// gracefully by `stopChild` rather than orphaned or killed in the middle of a projection.
// Logged after the services are provided, so a service that cannot be built is reported too, not a silent exit 1.
NodeRuntime.runMain(
  main.pipe(
    Effect.provide(MigratorLive),
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
  ),
  { disableErrorReporting: true },
);
