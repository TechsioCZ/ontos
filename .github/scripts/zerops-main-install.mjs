// Run from app/ on one clean checkout: native prepare -> migrate -> services.
// Publication consumes the original per-unit native receipts, never the build or the service labels.
import { existsSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { CoreDatabase } from '../../app/packages/core-runtime/src/db/client.ts';
import { loadSelectedDatabaseIdentityConnections } from '../../app/packages/core-runtime/src/db/config.ts';
import { DATABASE_IDENTITIES } from '../../app/packages/core-runtime/src/db/database-identities.ts';
import { coreRelations } from '../../app/packages/core-runtime/src/db/schema.ts';
import { parseSpiceDbDatabaseBootstrapConfig } from '../../app/packages/core-runtime/src/install/spicedb-database-config.ts';
import {
  applicationCompositionRevision,
  decodeActiveApplicationCompositionSnapshot,
} from '../../app/scripts/active-application-composition.mts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  runApplicationCompositionMigration,
  withApplicationCompositionPublicationLock,
} from '../../app/scripts/application-composition-authority-publication.mts';
import { ApplicationCompositionLegacyOwnersLive } from '../../app/scripts/application-composition-legacy-owners.mts';
import { pendingMigrationRuntimeIdentityIds } from '../../app/scripts/application-migration-inventory.mts';
import {
  applicationMigrationPublicationMode,
  materializeApplicationMigrationProvider,
} from '../../app/scripts/application-migration-publication.mts';
import {
  assertMigrationVerificationOnly,
  assertSameApplicationMigrationTargets,
  observeApplicationMigrationState,
  prepareApplicationMigrationPlan,
  readApplicationMigrationRequirements,
  reconcileApplicationMigrationOwner,
} from '../../app/scripts/application-migration-runtime.mts';
import { saveGreenfieldProgress } from '../../app/scripts/greenfield-composition.mts';
import { readReviewedApplicationReleaseIntent } from '../../app/scripts/application-release-intent.mts';
import {
  deployImmutableNodeRelease,
  deriveImmutableNodeReleasePlan,
  makeImmutableNodeReleasePublicationCandidate,
  observeImmutableNodeReceipt,
  requirePlannedSourceRevision,
} from '../../app/scripts/immutable-application-release.mts';
import { materializeZeropsEnvironment } from '../../app/scripts/materialize-zerops-environment.mts';
import { OpsShellLive, runCommand } from '../../app/scripts/ops/ops-shell.mts';
import { quoteLiteral } from '../../app/scripts/postgres/database-login-roles.mts';
import {
  configuredInitialCutover,
  readExpectedPublication,
  readPublishedSnapshot,
} from '../../app/scripts/publish-active-application-composition.mts';
import { ZEROPS_PUBLIC_API_URL, ZeropsPublicApi, ZeropsPublicApiLive } from '../../app/scripts/zerops-public-api.mts';
import { inspect } from './zerops-main.mjs';
import {
  assertInventory,
  assertMigration,
  assertReceipt,
  installationOrder,
  internal,
  internalRecipe,
  receiptName,
  releaseDocuments,
  restoredInputs,
  pushArgs,
} from './zerops-main-install-contract.mjs';
import {
  assertOwnerSession,
  lockWitness,
  ownerMigrations,
  ownHolderQuery,
  pinnedExecutor,
} from './zerops-main-install-lock.mjs';

const require = createRequire(new URL('../../app/package.json', import.meta.url));
const { Effect, Exit, Layer, Option, Redacted } = require('effect');
const { migrate: drizzleMigrate } = require('drizzle-orm/pg-core/effect');
const { FetchHttpClient } = require('effect/http');
const { Reactivity } = require('effect/reactivity');
const { NodeRuntime, NodeServices } = require('@effect/platform-node');
const { parse, stringify } = require('yaml');
const root = resolve(import.meta.dirname, '../..');
const intentFile = 'topology/application-release-intent.json';
const text = (path) => readFileSync(path, 'utf8');
const read = (path) => JSON.parse(text(path));
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });

function context() {
  const env = process.env;
  const plan = JSON.parse(env.MAIN_PLAN);
  const placement = JSON.parse(env.MAIN_PLACEMENT);
  const order = installationOrder(plan, placement);
  const temp = realpathSync(env.RUNNER_TEMP);
  if (
    process.cwd() !== join(root, 'app') ||
    !relative(root, temp).startsWith('../') ||
    env.ONTOS_GREENFIELD_PROOF_FILE !== join(temp, 'greenfield.json') ||
    env.GITHUB_SHA !== plan.sha ||
    env.MAIN_ZEROPS_PROJECT_ID !== placement.projectId ||
    env.ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL !== env.MAIN_COMPOSITION_URL ||
    !env.CLOUDFLARE_ACCOUNT_ID ||
    new URL(env.MAIN_COMPOSITION_URL).pathname.split('/')[4] !== env.CLOUDFLARE_ACCOUNT_ID ||
    !env.CLOUDFLARE_API_TOKEN ||
    !env.DATABASE_URL ||
    !env.DATABASE_ADMIN_URL
  ) {
    throw new Error('Invalid main installation environment');
  }
  const file = (name) => join(temp, name);
  return {
    env,
    plan,
    placement,
    order,
    file,
    candidateFile: file('candidate.json'),
    expectedCompositionFile: file('expected-composition.json'),
    selectionFile: file('selection.json'),
    zeropsYamlPath: file('zerops.yaml'),
  };
}

const clean = ({ plan }) => requirePlannedSourceRevision(root, { sourceRevision: plan.sha }, 'Main source changed');

// Always rediscover placement through the same masked, read-only gate. Do not retain provider bodies.
const inspectLive = ({ env, plan, placement, baseline }, witnessed = {}) =>
  Effect.tryPromise(async () => {
    let list;
    const live = await inspect(env, plan, async (path) => {
      const response = await fetch(`${ZEROPS_PUBLIC_API_URL}${path}`, {
        headers: { Authorization: `Bearer ${env.MAIN_ZEROPS_READ_TOKEN}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error('Main provider inspection failed');
      const body = await response.json();
      if (path.includes('/service-stack?')) list = body.list;
      return body;
    });
    assertInventory(plan, placement, live, list, baseline === null, witnessed);
  });

const readBaseline = ({ file }) =>
  Effect.gen(function* () {
    const encoded = text(file('baseline.json'));
    return encoded.trim() === 'null' ? null : yield* decodeActiveApplicationCompositionSnapshot(encoded);
  });

const prepare = (ctx) =>
  Effect.gen(function* () {
    const { candidateFile, expectedCompositionFile, selectionFile, zeropsYamlPath, plan, placement, env, file } = ctx;
    const source = yield* materializeZeropsEnvironment(text('zerops.yaml'), {
      environment: 'production',
      spiceDbEndpoint: 'spicedb:50051',
      compositionIntentFile: intentFile,
    });
    if (text(zeropsYamlPath) !== source) throw new Error('Deployment YAML differs from the native production recipe');
    const intent = yield* readReviewedApplicationReleaseIntent(intentFile);
    const baseline = yield* readBaseline(ctx);
    const { candidate, composition } = yield* readExpectedPublication({
      candidateFile,
      expectedCompositionFile,
      selectionFile,
      intent,
    });
    const assets = new Map();
    for (const unit of plan.units) {
      const target = placement.targets.find((entry) => entry.setup === unit.setup);
      const release = yield* deriveImmutableNodeReleasePlan({
        appDirectory: resolve(unit.path),
        backend: { transport: 'node-http', baseUrl: target.baseUrl },
        projectId: placement.projectId,
        serviceId: target.serviceId,
        setup: unit.setup,
        workersDevSubdomain: env.MAIN_WORKERS_DEV_SUBDOMAIN,
      });
      const receipt = read(file(`${unit.id}.assets.json`));
      if (
        release.sourceRevision !== plan.sha ||
        release.appId !== unit.id ||
        !isDeepStrictEqual(receipt.plan, release)
      ) {
        throw new Error('Asset receipt is not for this exact build and placement');
      }
      assets.set(unit.setup, receipt);
    }
    const preflight = yield* makeImmutableNodeReleasePublicationCandidate({
      approvedBaseline: baseline ?? undefined,
      currentSourceRevision: plan.sha,
      intent,
      selection: read(selectionFile),
      phase: 'preflight',
      receipts: [],
      freshAssets: [...assets.values()].slice(0, -1),
      shell: assets.get('shellsuperapp'),
    });
    if (
      !isDeepStrictEqual(preflight, candidate) ||
      applicationCompositionRevision(composition) !== composition.revision
    ) {
      throw new Error('Prepared target does not match the reviewed fresh receipts');
    }
    const guard = { baselineRevision: candidate.baseline.revision, targetRevision: composition.revision };
    const identity = { sha: plan.sha, projectId: placement.projectId, ...guard };
    return { ...ctx, source, assets, guard, identity, baseline };
  });

const checkBeforeMigration = (ctx) =>
  Effect.gen(function* () {
    yield* inspectLive(ctx);
    yield* configuredInitialCutover('production', {
      projectId: ctx.placement.projectId,
      serviceId: ctx.placement.services.migrator,
    });
    const stored = yield* readPublishedSnapshot;
    if (Option.isNone(stored)) {
      if (ctx.baseline !== null) throw new Error('Main provider baseline disappeared');
    } else {
      const current = yield* decodeActiveApplicationCompositionSnapshot(stored.value);
      if (
        applicationCompositionRevision(current.composition) !== current.composition.revision ||
        !isDeepStrictEqual(current.composition, ctx.baseline?.composition)
      )
        throw new Error('Main provider baseline changed');
    }
  });

// A version label is not a source attestation. Require the exact clean push, a provider-side
// HEAD assertion, successful readiness, and a new native version bound to both IDs.
const pushInternal = (ctx, setup, source, witness) =>
  Effect.gen(function* () {
    const { placement, file } = ctx;
    const serviceId = placement.services[setup];
    const api = yield* ZeropsPublicApi;
    const status = (yield* api.serviceStack(serviceId)).status;
    const previous = status === 'ACTIVE' ? yield* api.activeAppVersion(placement.projectId, serviceId) : null;
    if (setup === 'migrator' && status !== 'READY_TO_DEPLOY' && status !== 'STOPPED')
      throw new Error('Unexpected migrator state');
    const recipe = internalRecipe(parse(source).zerops, setup, placement.sha, witness);
    const yamlPath = file(`install-${setup}.yaml`);
    writeFileSync(yamlPath, stringify({ zerops: [recipe] }), { mode: 0o600 });
    const push = Effect.gen(function* () {
      yield* clean(ctx);
      yield* runCommand({
        command: 'zcli',
        cwd: root,
        args: pushArgs(placement, setup, yamlPath),
        captureProviderFailure: true,
        env: { ZEROPS_TOKEN: Redacted.make(ctx.env.ZEROPS_TOKEN) },
      });
      yield* clean(ctx);
      const nativeVersion = yield* api.activeAppVersion(placement.projectId, serviceId);
      if (previous?.id === nativeVersion.id) throw new Error('Native service did not advance');
      const receipt = {
        nativeVersion,
        sourceEvidence: { kind: 'witnessed-clean-git-push', sourceRevision: placement.sha },
      };
      assertReceipt(receipt, placement, setup);
      return receipt;
    });
    if (setup !== 'migrator') return yield* push;
    // The uninterruptible release also runs for a failed/ambiguous push or a failed readback.
    // A stop failure is fatal, not evidence that the migration completed.
    return yield* withMigratorShutdown(push, api, serviceId);
  });

export function withMigratorShutdown(push, api, serviceId) {
  return Effect.acquireUseRelease(
    Effect.void,
    () => push,
    () => api.stopService(serviceId).pipe(Effect.orDie),
  );
}

// CREATE DATABASE must run outside a transaction, but not outside the publication session.
const prepareSpiceDb = (client) =>
  Effect.gen(function* () {
    const config = parseSpiceDbDatabaseBootstrapConfig({
      DATABASE_ADMIN_URL: process.env.DATABASE_ADMIN_URL,
      SPICEDB_DATABASE_PASSWORD: Redacted.make(process.env.SPICEDB_DATABASE_PASSWORD),
    });
    const roles = yield* client.unsafe("select 1 from pg_catalog.pg_roles where rolname = 'spicedb'");
    yield* client.unsafe(
      `${roles.length ? 'alter' : 'create'} role spicedb login password ${quoteLiteral(config.password)} nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
    );
    const [existing] = yield* client.unsafe(
      "select pg_catalog.pg_get_userbyid(datdba) as owner from pg_catalog.pg_database where datname = 'spicedb'",
    );
    if (!existing) yield* client.unsafe('create database spicedb owner spicedb');
    else if (existing.owner !== config.user) throw new Error('Unexpected SpiceDB database owner');
  });

const prepareRoles = (client, identities, bootstrapRuntimeRoles) =>
  Effect.gen(function* () {
    if (!identities.length) return;
    const { admin, runtime } = yield* loadSelectedDatabaseIdentityConnections({ identityIds: identities });
    const passwords = new Map();
    for (const { id, role } of DATABASE_IDENTITIES) {
      if (!identities.includes(id)) continue;
      const url = new URL(runtime.get(id).connectionString);
      const password = url.searchParams.getAll('password').at(-1) ?? decodeURIComponent(url.password);
      if (!password) throw new Error('Missing selected database identity password');
      passwords.set(role, Redacted.make(password));
    }
    yield* bootstrapRuntimeRoles(client, { database: admin.database, identities, passwords });
  });

const verifyOwner = (stream) =>
  Effect.gen(function* () {
    if (!stream.verifierPaths.length) throw new Error('Missing native owner verifier');
    for (const path of stream.verifierPaths) {
      yield* runCommand({ command: process.execPath, args: [path] }).pipe(Effect.timeout('120 seconds'));
    }
  });

// Keep native ambiguous-commit handling: always inspect after an attempt, including interruption.
// A committed but unacknowledged attempt still fails this release, even if recovery verification passes.
export function attemptOwner(operation, attempted, targets, observe, verifyCommitted) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(restore(operation));
      const reconciliation = yield* Effect.exit(
        Effect.gen(function* () {
          const observed = yield* observe;
          yield* assertSameApplicationMigrationTargets(targets, observed.nativeTargets);
          if (observed.observations.length !== 1) throw new Error('Expected exactly one owner migration outcome');
          return yield* reconcileApplicationMigrationOwner(attempted, observed.observations[0], verifyCommitted);
        }),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      if (Exit.isFailure(reconciliation)) return yield* Effect.failCause(reconciliation.cause);
      if (reconciliation.value !== 'committed') throw new Error('Missing committed owner journal and schema');
    }),
  );
}

export const migrateOwner = (executor, stream, targets, witness) =>
  Effect.gen(function* () {
    const files = yield* Effect.tryPromise(() => ownerMigrations(stream));
    const client = executor.$client;
    // Include journal creation and upgrades in the same owner transaction as the SQL and journal writes.
    yield* client.withTransaction(
      Effect.gen(function* () {
        assertOwnerSession(yield* client.unsafe(ownHolderQuery), witness, targets);
        yield* drizzleMigrate(files, executor.session, {
          migrationsFolder: stream.migrationDirectory,
          migrationsSchema: 'drizzle',
          migrationsTable: stream.journalName,
        });
      }),
    );
  });

// MAIN has a single private db18 target. Never open a second DDL path for a different database
// or an unrecognised preparation script. Only the read-only verifiers run in child processes.
const contacts = 'verticals/party-registry/scripts/prepare-contacts-migration.mts';
const loadOwnerGateways = (streams) =>
  Effect.gen(function* () {
    if (
      streams.some((stream) => stream.database !== 'primary' || stream.preparationScripts.some((p) => p !== contacts))
    ) {
      throw new Error('Unsupported MAIN migration target or preparation');
    }
    const { bootstrapRuntimeRoles } = yield* Effect.tryPromise(
      () => import('../../app/scripts/postgres/runtime-role-bootstrap.mts'),
    );
    const preparations = new Map();
    if (streams.some((stream) => stream.preparationScripts.includes(contacts))) {
      const { prepareContactsMigration } = yield* Effect.tryPromise(
        () => import('../../app/verticals/party-registry/scripts/prepare-contacts-migration.mts'),
      );
      preparations.set(contacts, prepareContactsMigration);
    }
    return { bootstrapRuntimeRoles, preparations };
  });

const migrateOwners = (requirements, current, executor, witness, gateways) =>
  Effect.gen(function* () {
    const { nativeTargets, plan, streams } = current;
    const client = executor.$client;
    const check = Effect.gen(function* () {
      assertOwnerSession(yield* client.unsafe(ownHolderQuery), witness, nativeTargets);
    });
    let needsInfrastructure = requirements.mode === 'all';
    for (const owner of plan.owners) {
      const stream = streams.find((entry) => entry.ownerId === owner.ownerId);
      if (!stream) throw new Error('Missing native owner stream');
      // On restart, verify every journaled predecessor before even preparing the next owner.
      if (!owner.pendingMigrations.length) {
        yield* verifyOwner(stream);
        continue;
      }
      yield* check;
      if (needsInfrastructure) {
        yield* prepareSpiceDb(client);
        needsInfrastructure = false;
      }
      const identities = pendingMigrationRuntimeIdentityIds(stream, owner.pendingMigrations);
      const grants = prepareRoles(client, identities, gateways.bootstrapRuntimeRoles);
      yield* grants;
      for (const script of stream.preparationScripts) yield* gateways.preparations.get(script)(client);
      const fresh = yield* prepareApplicationMigrationPlan(requirements);
      yield* assertSameApplicationMigrationTargets(nativeTargets, fresh.nativeTargets);
      const attempted = fresh.plan.owners.find((entry) => entry.ownerId === owner.ownerId);
      if (!attempted) throw new Error('Missing native owner observation');
      if (!attempted.pendingMigrations.length) {
        yield* verifyOwner(stream);
        continue;
      }
      yield* attemptOwner(
        migrateOwner(executor, stream, nativeTargets, witness),
        attempted,
        nativeTargets,
        observeApplicationMigrationState([stream]),
        check.pipe(Effect.andThen(grants), Effect.andThen(verifyOwner(stream))),
      );
    }
    yield* check;
  });

const migrate = (ctx, report) =>
  Effect.gen(function* () {
    const requirements = yield* readApplicationMigrationRequirements(intentFile);
    const before = yield* prepareApplicationMigrationPlan(requirements);
    const mode = applicationMigrationPublicationMode(before.plan);
    if (ctx.baseline === null && (requirements.mode !== 'all' || mode === 'none')) {
      throw new Error('First installation requires full native owner initialization');
    }
    const check = checkBeforeMigration(ctx);
    const record = { ...ctx.identity, mode };
    yield* Effect.logInfo(`Main migration: ${mode} at ${ctx.plan.sha}`);
    if (mode === 'none') {
      yield* withApplicationCompositionPublicationLock(check, ctx.guard);
    } else {
      // Resolve the migration-only imports and reject unsupported paths before sealing the baseline.
      const gateways = mode === 'migrate' ? yield* loadOwnerGateways(before.streams) : null;
      const yaml = yield* materializeApplicationMigrationProvider(ctx.source, {
        intentFile,
        verifyOnly: true,
      });
      const database = yield* CoreDatabase;
      const executor = yield* pinnedExecutor(database.executor.$client, coreRelations);
      report('INSTALL_CUTOVER');
      const deployment = Effect.gen(function* () {
        yield* check;
        const client = executor.$client;
        const witness = lockWitness(yield* client.unsafe(ownHolderQuery));
        const current = yield* prepareApplicationMigrationPlan(requirements);
        yield* assertSameApplicationMigrationTargets(before.nativeTargets, current.nativeTargets);
        if (mode === 'migrate') {
          yield* clean(ctx);
          report('INSTALL_OWNERS');
          yield* migrateOwners(requirements, current, executor, witness, gateways);
        } else yield* assertMigrationVerificationOnly(current.plan);
        report('INSTALL_MIGRATOR');
        const receipt = yield* pushInternal(ctx, 'migrator', yaml, witness);
        const after = yield* prepareApplicationMigrationPlan(requirements);
        yield* assertSameApplicationMigrationTargets(before.nativeTargets, after.nativeTargets);
        yield* assertMigrationVerificationOnly(after.plan);
        if (lockWitness(yield* client.unsafe(ownHolderQuery)) !== witness) throw new Error('Publication lock lost');
        return receipt;
      });
      record.migrator = yield* runApplicationCompositionMigration(deployment, check, ctx.guard, mode).pipe(
        Effect.provideService(CoreDatabase, { executor }),
      );
    }
    write(ctx.file('migration.json'), record);
  }).pipe(Effect.scoped);

export const installNode = (ctx, setup, prior, deploy = deployImmutableNodeRelease) =>
  Effect.gen(function* () {
    const { candidateFile, selectionFile, expectedCompositionFile, zeropsYamlPath, placement, assets } = ctx;
    const assetReceipt = assets.get(setup);
    const unit = ctx.plan.units.find((entry) => entry.setup === setup);
    if (!unit || assetReceipt?.plan.appId !== unit.id) throw new Error('Missing or mismatched Node installation unit');
    if (prior) {
      // Never push over prior success on a same-run retry. Re-observe the original pins and deployment.
      const receipt = prior;
      assertReceipt(receipt, placement, setup);
      if (
        !isDeepStrictEqual(receipt.plan, assetReceipt.plan) ||
        !isDeepStrictEqual(receipt.artifacts, assetReceipt.artifacts) ||
        receipt.assetsVersionId !== assetReceipt.assetsVersionId
      )
        throw new Error('Retried Node assets changed');
      yield* withApplicationCompositionPublicationLock(observeImmutableNodeReceipt(receipt), ctx.guard);
      return receipt;
    }
    // This native operation acquires its own baseline/target lock; never nest the same session lock.
    const receipt = yield* deploy({
      appDirectory: resolve(unit.path),
      assetReceipt,
      candidateFile,
      expectedCompositionFile,
      intentFile,
      selectionFile,
      zeropsYamlPath,
    });
    assertReceipt(receipt, placement, setup);
    return receipt;
  });

// Keep only the reviewed release inputs and original successful provider receipts.
// A lost runner resumes the same push; a provider change without a receipt fails closed.
const checkpoint = (ctx, installed) =>
  Effect.gen(function* () {
    const files = Object.fromEntries(releaseDocuments(ctx.plan).map((name) => [name, read(ctx.file(`${name}.json`))]));
    for (const [setup, receipt] of Object.entries(installed)) files[receiptName(setup)] = receipt;
    yield* saveGreenfieldProgress(
      ctx.env.ONTOS_GREENFIELD_PROOF_FILE,
      JSON.stringify({
        run: ctx.env.GITHUB_RUN_ID,
        sha: ctx.plan.sha,
        baselineRevision: ctx.guard.baselineRevision,
        target: read(ctx.expectedCompositionFile),
        files,
      }),
    );
    yield* inspectLive(ctx, installed);
  });

function restore(ctx) {
  const path = `${ctx.env.ONTOS_GREENFIELD_PROOF_FILE}.resume`;
  if (!existsSync(path)) return {};
  const { documents, witnessed } = restoredInputs(read(path), ctx.plan, ctx.placement, ctx.env.GITHUB_RUN_ID);
  for (const [name, value] of Object.entries(documents)) write(ctx.file(`${name}.json`), value);
  return witnessed;
}

const installServices = (ctx, witnessed) =>
  Effect.gen(function* () {
    const { file, placement, order, identity } = ctx;
    const migration = read(file('migration.json'));
    assertMigration(migration, identity, placement);
    const api = yield* ZeropsPublicApi;
    const requirements = yield* readApplicationMigrationRequirements(intentFile);
    const current = yield* prepareApplicationMigrationPlan(requirements);
    yield* assertMigrationVerificationOnly(current.plan);
    if ((migration.mode === 'none') !== (applicationMigrationPublicationMode(current.plan) === 'none')) {
      throw new Error('Migration receipt does not cover the reviewed owners');
    }
    if (migration.migrator && (yield* api.serviceStack(placement.services.migrator)).status !== 'STOPPED') {
      throw new Error('Privileged migrator not stopped');
    }
    if (Object.hasOwn(witnessed, 'spicedb')) {
      // A new runner may reuse deployment evidence, never a stale schema observation.
      yield* withApplicationCompositionPublicationLock(
        Effect.forEach(current.streams, verifyOwner, { discard: true }),
        ctx.guard,
      );
    }
    const installed = { ...witnessed };
    for (const setup of order.slice(1)) {
      const path = file(`${receiptName(setup)}.json`);
      const prior = witnessed[setup];
      if (prior ? !isDeepStrictEqual(prior, read(path)) : existsSync(path)) throw new Error('Unexpected local receipt');
      yield* Effect.logInfo(`${prior ? 'Rechecking' : 'Installing'} ${setup} at ${identity.sha}`);
      if (!internal.includes(setup)) {
        installed[setup] = yield* installNode(ctx, setup, prior);
        if (!prior) {
          yield* withApplicationCompositionPublicationLock(checkpoint(ctx, installed), ctx.guard);
          write(path, installed[setup]);
        }
        continue;
      }
      installed[setup] = yield* withApplicationCompositionPublicationLock(
        Effect.gen(function* () {
          yield* inspectLive(ctx, installed);
          if (prior) {
            const receipt = prior;
            assertReceipt(receipt, placement, setup);
            const current = yield* api.activeAppVersion(placement.projectId, placement.services[setup]);
            if (!isDeepStrictEqual(current, receipt.nativeVersion)) throw new Error('Internal service drift on retry');
            return receipt;
          }
          const receipt = yield* pushInternal(ctx, setup, ctx.source);
          yield* checkpoint(ctx, { ...installed, [setup]: receipt });
          write(path, receipt);
          return receipt;
        }),
        ctx.guard,
      );
    }
    yield* withApplicationCompositionPublicationLock(
      Effect.gen(function* () {
        yield* clean(ctx);
        yield* inspectLive(ctx, installed);
        for (const [setup, receipt] of Object.entries(installed)) {
          const current = yield* api.activeAppVersion(placement.projectId, placement.services[setup]);
          if (!isDeepStrictEqual(current, receipt.nativeVersion)) throw new Error('Installed service version changed');
        }
        write(file('installation.json'), {
          ...migration,
          spicedb: installed.spicedb,
          outbox: installed['outbox-worker-host'],
        });
      }),
      ctx.guard,
    );
  });

if (import.meta.main) {
  const command = process.argv[2];
  if (!['migrate', 'services'].includes(command) || process.argv.length !== 3) {
    throw new Error('Usage: node ../.github/scripts/zerops-main-install.mjs migrate|services');
  }
  const ctx = context();
  if (!ctx.env.ZEROPS_TOKEN?.trim() || !isAbsolute(ctx.env.ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY ?? '')) {
    throw new Error('Require deployment token and absolute private legacy evidence directory');
  }
  const services = Layer.mergeAll(
    ApplicationCompositionAuthorityAdminDatabaseLive,
    ApplicationCompositionLegacyOwnersLive,
    OpsShellLive,
    ZeropsPublicApiLive,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        Reactivity.layer,
        FetchHttpClient.layer,
        Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'error' }),
      ),
    ),
  );
  let phase = 'INSTALL_SOURCE';
  const operation = Effect.gen(function* () {
    yield* clean(ctx);
    phase = 'INSTALL_TARGET';
    const witnessed = command === 'services' ? restore(ctx) : {};
    const prepared = yield* prepare(ctx);
    phase = 'INSTALL_INVENTORY';
    yield* inspectLive(prepared, witnessed);
    phase = command === 'migrate' ? 'INSTALL_PLAN' : 'INSTALL_SERVICES';
    yield* command === 'migrate'
      ? migrate(prepared, (stage) => {
          phase = stage;
        })
      : installServices(prepared, witnessed);
    yield* Effect.logInfo(`Completed ${command} at ${ctx.plan.sha}`);
  });
  // Nested provider failures may contain response bodies, credentials or command output.
  NodeRuntime.runMain(
    operation.pipe(
      Effect.provide(services),
      Effect.catchCause(() => {
        if (ctx.env.ONTOS_MAIN_INSTALL_REPORT === '1') writeSync(3, phase);
        return Effect.fail(new Error(`Main installation failed: ${phase}`));
      }),
    ),
  );
}
