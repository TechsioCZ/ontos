import { OutboxPayloadSchema as partyCreatedPayloadSchema } from '@app/party-registry/outbox/party-registry-party-created-v1';
import { applicationCompositionContentRevision } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { OutboxPayloadSchema as measureDispatchedPayloadSchema } from '@app/privacy-contracts/outbox/privacy-measure-dispatched';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, asc, eq, sql } from 'drizzle-orm';
import {
  Config,
  Console,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';
import { parse as parseYaml } from 'yaml';

import { DATABASE_POOLS, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  searchIndexEntries,
  tenantModuleStates,
  tenants,
} from '../../packages/core-runtime/src/db/schema.ts';
import { ONTOS_SHELL_CONTRIBUTION_ABI } from '../../packages/core-runtime/src/modules/application-composition.ts';
import { OntosModuleDeploymentContractSchema } from '../../packages/core-runtime/src/modules/manifest.ts';
import type { OntosModuleDeploymentContract } from '../../packages/core-runtime/src/modules/manifest.ts';
import { deriveModuleIntrinsicRequirements } from '../../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import {
  compositionFixtureContentDigest,
  makeModuleContractFixture,
} from '../../packages/core-runtime/src/testing/module-contract.ts';
import {
  freshOutboxWorkerCompositionSnapshot,
  makeOutboxWorkerComposition,
} from '../../packages/core-runtime/tests/support/outbox-worker-composition.ts';
import { parties } from '../../verticals/party-registry/src/db/schema.ts';
import { encodeActiveApplicationCompositionSnapshot } from '../active-application-composition.mts';
import { serveHostProofSource } from '../outbox-worker-host-proof-fixture.mts';

/*
 * #1810 (C10): does one dedicated Outbox Worker keep working while another one is killed, and does the killed one
 * recover its durable work?
 *
 * Real: the `party-registry-worker` and `privacy-worker` deployment bundles materialized by `zerops:materialize` and
 * started with their `zerops.yaml` start commands as separate Node processes; their compiled registrations, handlers,
 * subscriptions, build markers, database identities and health servers; PostgreSQL claims, leases, attempts and the
 * Core Search projection the Party worker writes; the Node composition source over loopback HTTP; SIGKILL.
 *
 * Substituted: the approved Application Composition (a local two-module fixture; only each owner's build marker, module
 * requirements, operation contracts and subscriptions come from its derived deployment contract), the producers (matched
 * messages and deliveries are inserted directly), the PostgreSQL cluster (one disposable local clone), the packaged Node
 * (the one on PATH runs the bundle) and the process environment (this test's own, not a deployment's). A held tenant row
 * lock places the kill between the Party handler's committed effect and the delivery acknowledgement. The Privacy
 * handler admits a handoff and writes no business state of its own.
 *
 * This is a local dedicated-mode witness. It says nothing about which topology a deployment runs, and the co-hosted
 * fail-fast and typed-cycle controls stay in `outbox-host.test.ts` and `outbox-poller.test.ts`.
 */

const appRoot = new URL('../../', import.meta.url).pathname;
const repositoryRoot = new URL('../../../', import.meta.url).pathname;
const LEASE_MS = 30_000;
const PARTY_MODULE = 'party.registry';
/** No request of this witness may leave the machine or reach a real API. */
const NO_API = 'http://127.0.0.1:1';

const party = {
  appId: 'party-registry',
  claimPrefix: 'party.registry-outbox-worker',
  databaseVariable: 'PARTY_REGISTRY_WORKER_DATABASE_URL',
  moduleId: PARTY_MODULE,
  producer: PARTY_MODULE,
  topic: 'party.registry.party-created.v1',
  workerKey: 'party.registry.project-party-created-to-search',
} as const;
const privacy = {
  appId: 'privacy',
  claimPrefix: 'privacy.core-outbox-worker',
  databaseVariable: 'DATABASE_URL',
  moduleId: 'privacy.core',
  producer: 'privacy.core',
  topic: 'privacy.measure.dispatched',
  workerKey: 'privacy.core.privacy-measure-dispatch',
} as const;
type Owner = typeof party | typeof privacy;

class WorkerWitnessFailure extends Schema.TaggedError<WorkerWitnessFailure>()('WorkerWitnessFailure', {
  reason: Schema.String,
}) {}

const services = Layer.mergeAll(
  NodeChildProcessSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  NodeCrypto.layer,
  FetchHttpClient.layer,
);

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

/** Polls an observation until it holds, naming what never happened. */
const eventually = <Failure, Requirements>(
  what: string,
  observation: Effect.Effect<boolean, Failure, Requirements>,
  within: `${number} seconds` = '30 seconds',
) =>
  observation.pipe(
    Effect.filterOrFail(
      (holds) => holds,
      () => new WorkerWitnessFailure({ reason: `not yet: ${what}` }),
    ),
    Effect.retry({ schedule: Schedule.spaced('100 millis') }),
    Effect.timeoutOrElse({
      duration: within,
      orElse: () => Effect.fail(new WorkerWitnessFailure({ reason: `never observed: ${what}` })),
    }),
  );

const ZeropsSchema = Schema.Struct({
  zerops: Schema.Array(Schema.Struct({ run: Schema.Struct({ start: Schema.String }), setup: Schema.String })),
});

const runToText = Effect.fn('WorkerRestartWitness.runToText')(function* runToText(
  command: ChildProcess.Command,
  what: string,
) {
  const child = yield* command;
  const [code, output] = yield* Effect.all([child.exitCode, child.all.pipe(Stream.decodeText(), Stream.mkString)], {
    concurrency: 2,
  });
  if (code !== 0) {
    return yield* new WorkerWitnessFailure({ reason: `${what} failed: ${output.slice(-4000)}` });
  }
  return output.trim();
});

/** Builds one dedicated worker exactly as its deployment does and reads its start command from `zerops.yaml`. */
const materializeWorker = Effect.fn('WorkerRestartWitness.materialize')(function* materialize(
  owner: Owner,
  sourceRevision: string,
) {
  const setup = `${owner.appId}-worker`;
  const fileSystem = yield* FileSystem.FileSystem;
  // The bundle is build output of this run only; leave none behind for later repository gates.
  yield* Effect.addFinalizer(() =>
    fileSystem.remove(`${appRoot}.zerops/runtime/${setup}`, { force: true, recursive: true }).pipe(Effect.ignore),
  );
  yield* runToText(
    ChildProcess.make(
      'pnpm',
      [
        'run',
        'zerops:materialize',
        '--app',
        owner.appId,
        '--package',
        `@app/${owner.appId}`,
        '--package-dir',
        `verticals/${owner.appId}`,
        '--worker',
      ],
      { cwd: appRoot, env: { ULTRAMODERN_SOURCE_REVISION: sourceRevision }, extendEnv: true },
    ),
    `materializing ${owner.appId}`,
  );
  const { zerops } = yield* Schema.decodeUnknownEffect(ZeropsSchema)(
    parseYaml(yield* fileSystem.readFileString(`${appRoot}zerops.yaml`)),
  );
  const start = zerops.find((candidate) => candidate.setup === setup)?.run.start;
  if (start === undefined) {
    return yield* new WorkerWitnessFailure({ reason: `${setup} has no start command` });
  }
  return { owner, setup, start };
});
type Materialized = Effect.Success<ReturnType<typeof materializeWorker>>;

/**
 * Each owner's deployment contract exactly as its release derives it, for the same source revision as the bundle. It runs
 * in a plain Node process because the derivation loads owner sources and cannot run inside the Rstest bundle.
 */
const deriveContracts = Effect.fn('WorkerRestartWitness.deriveContracts')(function* deriveContracts(
  sourceRevision: string,
  owners: readonly Owner[],
) {
  const program = `import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { OntosModuleDeploymentContractSchema } from './packages/core-runtime/src/modules/manifest.ts';
import { deriveOntosModuleDeploymentContract } from './scripts/generate-ontos-module-contract.mts';
const [target, ...verticals] = process.argv.slice(1);
await Effect.runPromise(Effect.gen(function* () {
  const contracts = yield* Effect.forEach(verticals, (vertical) =>
    deriveOntosModuleDeploymentContract({ vertical, workspaceRoot: process.cwd() }), { concurrency: 1 });
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)))(contracts);
  yield* (yield* FileSystem.FileSystem).writeFileString(target, encoded);
}).pipe(Effect.provide(NodeServices.layer)));
process.exit(0);`;
  const fileSystem = yield* FileSystem.FileSystem;
  const target = `${yield* fileSystem.makeTempDirectoryScoped({ prefix: 'ontos-1810-' })}/contracts.json`;
  yield* runToText(
    ChildProcess.make(
      process.execPath,
      ['--input-type=module', '--eval', program, target, ...owners.map(({ appId }) => appId)],
      { cwd: appRoot, env: { ULTRAMODERN_SOURCE_REVISION: sourceRevision }, extendEnv: true },
    ),
    'deriving the owner contracts',
  );
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)))(
    yield* fileSystem.readFileString(target),
  );
});

/**
 * A two-module composition under a fixture Shell. Each owner keeps exactly what its compiled worker is admitted
 * against (build identity, requirements, Actions, API, operation contracts and subscriptions) and drops its browser
 * surface, which a fixture Shell cannot honour.
 */
const localComposition = Effect.fn('WorkerRestartWitness.composition')(function* composeLocally(
  derived: readonly OntosModuleDeploymentContract[],
) {
  const modules = yield* Effect.forEach(
    derived,
    Effect.fnUntraced(function* observeOwner({ deployment, manifest, runtime }) {
      const { appId, buildMarker } = deployment;
      const moduleId = manifest.module.id;
      const fixture = makeModuleContractFixture({ appId, buildMarker, moduleId });
      const { actions, api, operationContracts = [] } = manifest.publicSurface;
      // Admission reads absent operation contracts and requirements as empty ones.
      const requirements = manifest.requirements ?? {
        coreCapabilities: [],
        intrinsic: [],
        operations: [],
        schemaVersion: '1',
      };
      const contract = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)({
        ...fixture,
        manifest: {
          ...fixture.manifest,
          publicSurface: { ...fixture.manifest.publicSurface, actions, api, operationContracts },
          requirements,
        },
        runtime,
      });
      const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
        contract,
      );
      const sha256 = compositionFixtureContentDigest(contractDocument);
      const { dependencies, requiredCoreCapabilities } = deriveModuleIntrinsicRequirements(
        contract.manifest.requirements,
      );
      return {
        allowedContributions: [],
        backend: { baseUrl: `https://${appId}.example/`, transport: 'node-http' as const },
        contract: { sha256, url: `https://${appId}.example/.well-known/ontos-module-manifest.json` },
        contractDocument,
        dependencies,
        deployment: contract.deployment,
        federation: { execution: 'server' as const },
        moduleId,
        publicContract: { id: moduleId, sha256, version: contract.schemaVersion },
        requiredCoreCapabilities,
        requiredShellAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        sharedSingletons: [],
      };
    }),
    { concurrency: 1 },
  );
  const { shell } = makeOutboxWorkerComposition();
  const capabilities = new Map(
    modules.flatMap((module) => module.requiredCoreCapabilities.map((capability) => [capability.id, capability])),
  );
  const composition = {
    modules,
    revision: '0'.repeat(64),
    schemaVersion: '2' as const,
    shell: { ...shell, coreCapabilities: [...capabilities.values()] },
  };
  return yield* freshOutboxWorkerCompositionSnapshot({
    ...composition,
    revision: yield* applicationCompositionContentRevision(composition),
  });
});

const ListeningAddressSchema = Schema.Struct({ port: Schema.Number });
const freePort = Effect.callback<number>((resume) => {
  const server = process.getBuiltinModule('node:net').createServer();
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => resume(Effect.succeed(Schema.is(ListeningAddressSchema)(address) ? address.port : 0)));
  });
});

/** Every started process, so a failed run prints what each worker logged. */
type Logs = Ref.Ref<readonly (readonly [string, Ref.Ref<string>])[]>;

const startWorker = Effect.fn('WorkerRestartWitness.start')(function* start(
  logs: Logs,
  label: string,
  worker: Materialized,
  environment: Readonly<Record<string, string>>,
) {
  const port = yield* freePort;
  const searchPath = yield* Config.String('PATH');
  // `exec` keeps one process: the spawned pid is the worker's own Node process and the claim owner names it.
  const child = yield* ChildProcess.make('sh', ['-c', `exec ${worker.start}`], {
    cwd: repositoryRoot,
    env: {
      NODE_ENV: 'production',
      ONTOS_GATEWAY_MODULE_API_KEY: 'witness-module-credential-never-used',
      ONTOS_PARTY_REGISTRY_API_BASE_URL: NO_API,
      ONTOS_PRIVACY_API_BASE_URL: NO_API,
      ONTOS_SHELL_GATEWAY_BASE_URL: NO_API,
      OUTBOX_WORKER_HEALTH_PORT: String(port),
      OUTBOX_WORKER_POLL_INTERVAL_MS: '250',
      PATH: searchPath,
      ULTRAMODERN_ZEROPS_SERVICE: worker.setup,
      ...environment,
    },
    extendEnv: false,
  });
  const output = yield* Ref.make('');
  yield* Ref.update(logs, (all) => [...all, [label, output] as const]);
  yield* child.all.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => Ref.update(output, (previous) => previous + text)),
    Effect.ignore,
    Effect.forkScoped,
  );
  const client = yield* HttpClient.HttpClient;
  const status = (route: '/live' | '/ready') =>
    client.get(`http://127.0.0.1:${port}${route}`).pipe(
      Effect.map((response) => response.status),
      Effect.timeout('2 seconds'),
      Effect.scoped,
      Effect.orElseSucceed(() => 'unreachable' as const),
    );
  const probe = Effect.all({ live: status('/live'), ready: status('/ready') }, { concurrency: 2 });
  return {
    child,
    claimOwnerPrefix: `${worker.owner.claimPrefix}:${child.pid}:`,
    output: Ref.get(output),
    probe,
    untilReady: eventually(
      `${label} /live and /ready 200`,
      probe.pipe(Effect.map(({ live, ready }) => live === 200 && ready === 200)),
      '60 seconds',
    ),
  };
});

it.live(
  'a killed dedicated worker leaves its sibling working and recovers its durable deliveries after the lease',
  () =>
    Effect.gen(function* dedicatedWorkerRestart() {
      const sourceRevision = yield* runToText(
        ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: appRoot }),
        'reading the source revision',
      );
      const [partyWorker, privacyWorker] = yield* Effect.all(
        [materializeWorker(party, sourceRevision), materializeWorker(privacy, sourceRevision)],
        { concurrency: 2 },
      );

      const contracts = yield* deriveContracts(sourceRevision, [party, privacy]);
      const composition = yield* localComposition(contracts);
      // The same composition approving another build of the Party owner than the running bundle.
      const otherPartyBuild = yield* localComposition(
        contracts.map((contract) =>
          contract.manifest.module.id === party.moduleId
            ? { ...contract, deployment: { ...contract.deployment, buildMarker: 'another-release' } }
            : contract,
        ),
      );
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'implementation-1810-worker-restart',
      });
      const { executor: database } = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
      const partyWorkerUrl = new URL(yield* Config.String(party.databaseVariable));
      partyWorkerUrl.pathname = new URL(isolated.connections.admin.connectionString).pathname;
      // The ledger of every committed claim transition; a rolled-back acknowledgement leaves no row.
      yield* database.execute(
        sql`create table public.witness_claim_ledger (
          sequence bigint generated always as identity primary key, delivery_id uuid not null, status text not null,
          claimed_by text, claimed_at timestamptz, claim_expires_at timestamptz, attempts_count integer not null)`,
        'objects',
      );
      yield* database.execute(
        sql`create function public.witness_record_claim() returns trigger language plpgsql security definer
          set search_path = pg_catalog as $$ begin
            insert into public.witness_claim_ledger
              (delivery_id, status, claimed_by, claimed_at, claim_expires_at, attempts_count)
            values (new.outbox_delivery_id, new.status, new.claimed_by, new.claimed_at, new.claim_expires_at,
              new.attempts_count);
            return new;
          end $$`,
        'objects',
      );
      yield* database.execute(
        sql`create trigger witness_claim_ledger_trigger after update on core.outbox_deliveries
          for each row execute function public.witness_record_claim()`,
        'objects',
      );

      const insertTenant = Effect.fn('WorkerRestartWitness.insertTenant')(function* insertTenant(owner: Owner) {
        const tenantId = yield* nextUuid;
        yield* database.insert(tenants).values({
          defaultLocale: 'en',
          name: `Worker restart ${owner.appId}`,
          slug: `worker-restart-${tenantId}`,
          status: 'active',
          tenantId,
        });
        yield* database.insert(tenantModuleStates).values({ moduleKey: owner.moduleId, state: 'active', tenantId });
        return tenantId;
      });
      // Separate tenants, so the lock that stalls the Party acknowledgement never touches Privacy work.
      const partyTenant = yield* insertTenant(party);
      const privacyTenant = yield* insertTenant(privacy);

      const names = new Map<string, string>();
      const enqueue = Effect.fn('WorkerRestartWitness.enqueue')(function* enqueueDelivery(
        name: string,
        owner: Owner,
        tenantId: string,
        subjectResourceId: string,
        payloadJson: (typeof outboxMessages.$inferInsert)['payloadJson'],
      ) {
        const now = yield* DateTime.nowAsDate;
        const [event] = yield* database
          .insert(domainEvents)
          .values({
            eventType: owner.topic,
            payloadJson,
            producerModuleKey: owner.producer,
            subjectModuleKey: owner.producer,
            subjectResourceId,
            subjectResourceType: 'worker-restart-witness',
            tenantId,
          })
          .returning({ domainEventId: domainEvents.domainEventId });
        const { domainEventId } = Option.getOrThrow(Option.fromNullishOr(event));
        const [message] = yield* database
          .insert(outboxMessages)
          .values({
            domainEventId,
            matchedAt: now,
            payloadJson,
            producerModuleKey: owner.producer,
            tenantId,
            topic: owner.topic,
          })
          .returning({ messageId: outboxMessages.outboxMessageId });
        const [delivery] = yield* database
          .insert(outboxDeliveries)
          .values({
            availableAt: now,
            consumerModuleKey: owner.moduleId,
            outboxMessageId: Option.getOrThrow(Option.fromNullishOr(message)).messageId,
            workerKey: owner.workerKey,
          })
          .returning({ deliveryId: outboxDeliveries.outboxDeliveryId });
        const { deliveryId } = Option.getOrThrow(Option.fromNullishOr(delivery));
        names.set(deliveryId, name);
        return deliveryId;
      });

      /** One Party fact and its delivery; the Party worker projects it into Core Search. */
      const enqueueParty = Effect.fn('WorkerRestartWitness.enqueueParty')(function* enqueuePartyWork(name: string) {
        const partyId = yield* nextUuid;
        yield* database.insert(parties).values({
          currentDisplayName: `Witness ${name}`,
          currentType: 'ORGANIZATION',
          partyId,
          tenantId: partyTenant,
        });
        const payload = yield* Schema.decodeUnknownEffect(partyCreatedPayloadSchema)({
          partyRef: {
            moduleId: party.moduleId,
            resourceId: partyId,
            resourceType: 'party.registry.party',
            tenantId: partyTenant,
          },
        });
        const deliveryId = yield* enqueue(name, party, partyTenant, partyId, payload);
        return { deliveryId, partyId };
      });

      const enqueuePrivacy = Effect.fn('WorkerRestartWitness.enqueuePrivacy')(function* enqueuePrivacyWork(
        name: string,
      ) {
        const reference = yield* nextUuid;
        const payload = yield* Schema.decodeUnknownEffect(measureDispatchedPayloadSchema)({
          handoff: {
            contentScopeRefs: [`content:${reference}`],
            controllerObligationRef: null,
            dispositionDecision: null,
            expectedEvidenceRefs: [],
            idempotencyKey: `witness:${reference}`,
            kind: 'RESTRICT',
            measureId: `measure:${reference}`,
            owningCapability: PARTY_MODULE,
            preconditionRefs: [],
            requestedAt: '2026-11-30T00:00:00.000Z',
            requestedResult: 'Restrict processing',
            resourceRefs: [`resource:${reference}`],
            right: null,
            sourceDecisionRef: `decision:${reference}`,
            sourceDecisionRevision: 1,
            subjectRef: `subject:${reference}`,
            taskId: `task:${reference}`,
            tenantId: privacyTenant,
          },
        });
        return yield* enqueue(name, privacy, privacyTenant, reference, payload);
      });

      const delivery = (deliveryId: string) =>
        database
          .select({
            attempts: outboxDeliveries.attemptsCount,
            claimedBy: outboxDeliveries.claimedBy,
            claimExpiresAt: outboxDeliveries.claimExpiresAt,
            status: outboxDeliveries.status,
          })
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxDeliveryId, deliveryId))
          .pipe(Effect.map(([row]) => Option.getOrThrow(Option.fromNullishOr(row))));
      const untilDone = (deliveryId: string) =>
        eventually(
          `delivery ${names.get(deliveryId)} done`,
          delivery(deliveryId).pipe(Effect.map(({ status }) => status === 'done')),
        );
      /** The committed claims of one delivery, in order. */
      const claims = (deliveryId: string) =>
        database.execute<{ readonly claimed_at_ms: string; readonly claimed_by: string; readonly expires_ms: string }>(
          sql`select claimed_by, (extract(epoch from claimed_at) * 1000)::bigint::text as claimed_at_ms,
            (extract(epoch from claim_expires_at) * 1000)::bigint::text as expires_ms
            from public.witness_claim_ledger where delivery_id = ${deliveryId} and status = 'processing'
            order by sequence`,
          'objects',
        );
      const claimOwners = (deliveryId: string) =>
        claims(deliveryId).pipe(Effect.map((rows) => rows.map((row) => row.claimed_by)));
      const projection = (partyId: string) =>
        database
          .select({ title: searchIndexEntries.title, version: searchIndexEntries.projectionVersion })
          .from(searchIndexEntries)
          .where(and(eq(searchIndexEntries.tenantId, partyTenant), eq(searchIndexEntries.sourceResourceId, partyId)));

      const document = yield* encodeActiveApplicationCompositionSnapshot(composition);
      const published = new Map([['/active', document]]);
      const compositionUrl = `${yield* serveHostProofSource(yield* Ref.make<ReadonlyMap<string, string>>(published))}/active`;
      const unapprovedUrl = `${yield* serveHostProofSource(
        yield* Ref.make<ReadonlyMap<string, string>>(
          new Map([['/active', yield* encodeActiveApplicationCompositionSnapshot(otherPartyBuild)]]),
        ),
      )}/active`;
      // A second source that has not published yet: its reader's polling cycles fail with a typed error.
      const lateSource = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const lateSourceUrl = `${yield* serveHostProofSource(lateSource)}/active`;

      const logs: Logs = yield* Ref.make<readonly (readonly [string, Ref.Ref<string>])[]>([]);
      const printLog = Effect.fnUntraced(function* printWorkerLog([label, output]: readonly [string, Ref.Ref<string>]) {
        yield* Console.error(`--- ${label}\n${(yield* Ref.get(output)).slice(-3000)}`);
      });
      const printLogs = Ref.get(logs).pipe(
        Effect.flatMap((all) => Effect.forEach(all, printLog, { concurrency: 1, discard: true })),
      );
      const partyEnvironment = (url: string) => ({
        ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: url,
        [party.databaseVariable]: partyWorkerUrl.href,
      });

      yield* Effect.gen(function* observeWorkers() {
        // Each worker receives only its own database identity.
        const partyFirst = yield* startWorker(logs, 'party#1', partyWorker, partyEnvironment(compositionUrl));
        yield* partyFirst.untilReady;

        // Before the sibling starts: the Party worker claims past an older pending Privacy delivery and leaves it.
        const b0 = yield* enqueuePrivacy('b0');
        const a0 = yield* enqueueParty('a0');
        yield* untilDone(a0.deliveryId);
        expect(yield* delivery(b0)).toMatchObject({ attempts: 0, claimedBy: null, status: 'pending' });

        // Before the fault: each worker claims and settles its own delivery.
        const sibling = yield* startWorker(logs, 'privacy#1', privacyWorker, {
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: compositionUrl,
          [privacy.databaseVariable]: isolated.connections.runtime.connectionString,
        });
        yield* sibling.untilReady;
        yield* untilDone(b0);
        expect(yield* claimOwners(a0.deliveryId)).toEqual([expect.stringContaining(partyFirst.claimOwnerPrefix)]);
        expect(yield* claimOwners(b0)).toEqual([expect.stringContaining(sibling.claimOwnerPrefix)]);
        expect(yield* projection(a0.partyId)).toHaveLength(1);

        // Fault: hold the Party tenant row so the handler commits its effect but cannot acknowledge the delivery.
        // `no key update` blocks the acknowledgement's `for update` and no foreign-key check of the handler.
        const locked = yield* Deferred.make<null>();
        const unlock = yield* Deferred.make<null>();
        const holder = yield* database
          .transaction((transaction) =>
            transaction
              .select({ tenantId: tenants.tenantId })
              .from(tenants)
              .where(eq(tenants.tenantId, partyTenant))
              .for('no key update')
              .pipe(Effect.andThen(Deferred.succeed(locked, null)), Effect.andThen(Deferred.await(unlock))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(locked);
        const a1 = yield* enqueueParty('a1');
        const a2 = yield* enqueueParty('a2');
        const blockedBackends = database
          .execute<{ readonly open: number; readonly waiting: number }>(
            sql`select count(*) filter (where wait_event_type = 'Lock')::int as waiting,
              count(*) filter (where xact_start is not null)::int as open
              from pg_stat_activity where datname = current_database() and usename = 'party_registry_worker'`,
            'objects',
          )
          .pipe(Effect.map(([row]) => Option.getOrThrow(Option.fromNullishOr(row))));
        yield* eventually(
          'the Party acknowledgement waiting on the held row',
          blockedBackends.pipe(Effect.map(({ waiting }) => waiting > 0)),
        );
        const inFlight = yield* delivery(a1.deliveryId);
        expect(inFlight).toMatchObject({ attempts: 1, status: 'processing' });
        expect(inFlight.claimedBy).toContain(partyFirst.claimOwnerPrefix);
        const leaseEnd = Option.getOrThrow(Option.fromNullishOr(inFlight.claimExpiresAt)).getTime();
        expect(yield* delivery(a2.deliveryId)).toMatchObject({ attempts: 0, claimedBy: null, status: 'pending' });
        const [effectBeforeKill] = yield* projection(a1.partyId);
        expect(effectBeforeKill?.title).toBe('Witness a1');
        expect(yield* projection(a2.partyId)).toHaveLength(0);
        // A live but stalled loop stops claiming to be ready; its sibling stays ready.
        yield* eventually(
          'the stalled Party worker reporting not ready',
          partyFirst.probe.pipe(Effect.map(({ live, ready }) => live === 200 && ready === 503)),
        );
        yield* sibling.untilReady;

        yield* partyFirst.child.kill({ killSignal: 'SIGKILL' });
        const killed = yield* Effect.flip(partyFirst.child.exitCode);
        expect(String(killed.reason.cause)).toContain('SIGKILL');
        yield* Deferred.succeed(unlock, null);
        yield* Fiber.join(holder);
        yield* eventually(
          'the killed worker transactions ending',
          blockedBackends.pipe(Effect.map(({ open }) => open === 0)),
        );
        expect(yield* partyFirst.probe).toEqual({ live: 'unreachable', ready: 'unreachable' });
        // The uncommitted acknowledgement is gone; the claim and the untouched work are durable.
        expect(yield* delivery(a1.deliveryId)).toMatchObject({
          attempts: 1,
          claimedBy: inFlight.claimedBy,
          status: 'processing',
        });
        expect(yield* delivery(a2.deliveryId)).toMatchObject({ attempts: 0, status: 'pending' });

        // While the Party worker is down its sibling keeps claiming and settling its own work only.
        const b1 = yield* enqueuePrivacy('b1');
        yield* untilDone(b1);
        expect(yield* claimOwners(b1)).toEqual([expect.stringContaining(sibling.claimOwnerPrefix)]);
        yield* sibling.untilReady;

        // Restart inside the lease, first against a source without an approved composition: a typed cycle failure
        // keeps the process alive and not ready, claims nothing, and is not a fatal host crash.
        const partySecond = yield* startWorker(logs, 'party#2', partyWorker, partyEnvironment(lateSourceUrl));
        yield* eventually(
          'the restarted worker reporting a typed cycle failure',
          partySecond.output.pipe(
            Effect.map(
              (text) =>
                text.includes('Outbox polling cycle failed') &&
                text.includes('ActiveApplicationCompositionUnavailableError'),
            ),
          ),
        );
        expect(yield* partySecond.probe).toEqual({ live: 200, ready: 503 });
        expect(yield* partySecond.child.isRunning).toBe(true);
        expect(yield* delivery(a2.deliveryId)).toMatchObject({ attempts: 0, status: 'pending' });
        // The same process recovers once the composition is published, and drains what stayed pending.
        yield* Ref.set(lateSource, published);
        yield* partySecond.untilReady;
        yield* untilDone(a2.deliveryId);
        expect(yield* claimOwners(a2.deliveryId)).toEqual([expect.stringContaining(partySecond.claimOwnerPrefix)]);
        // Not even the same owner takes the killed process's claim before its lease ends.
        expect(yield* delivery(a1.deliveryId)).toMatchObject({
          attempts: 1,
          claimedBy: inFlight.claimedBy,
          status: 'processing',
        });
        expect((yield* DateTime.nowAsDate).getTime()).toBeLessThan(leaseEnd);

        // Down again until after the lease: the live sibling never takes the expired foreign claim.
        yield* partySecond.child.kill({ killSignal: 'SIGKILL' });
        yield* Effect.flip(partySecond.child.exitCode);
        yield* eventually(
          'the lease expiring',
          DateTime.nowAsDate.pipe(Effect.map((now) => now.getTime() > leaseEnd + 1000)),
          '45 seconds',
        );
        // A build the composition does not approve is a typed cycle failure too: alive, not ready, claiming nothing.
        const unapproved = yield* startWorker(logs, 'party#unapproved', partyWorker, partyEnvironment(unapprovedUrl));
        yield* eventually(
          'the unapproved worker reporting a typed cycle failure',
          unapproved.output.pipe(
            Effect.map(
              (text) => text.includes('Outbox polling cycle failed') && text.includes('OutboxWorkerDescriptorError'),
            ),
          ),
        );
        expect(yield* unapproved.probe).toEqual({ live: 200, ready: 503 });
        expect(yield* unapproved.child.isRunning).toBe(true);
        yield* unapproved.child.kill({ killSignal: 'SIGKILL' });
        yield* Effect.flip(unapproved.child.exitCode);
        // A fatal start of a dedicated worker (its database identity is missing) exits only that process.
        const misconfigured = yield* startWorker(logs, 'party#fatal', partyWorker, {
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: compositionUrl,
        });
        expect(Number(yield* misconfigured.child.exitCode)).toBe(1);
        yield* eventually(
          'the fatal host failure being reported as a database configuration failure',
          misconfigured.output.pipe(
            Effect.map((text) => text.includes('Outbox Worker host failed: DatabaseConfigError')),
          ),
        );
        const b2 = yield* enqueuePrivacy('b2');
        yield* untilDone(b2);
        expect(yield* claimOwners(b2)).toEqual([expect.stringContaining(sibling.claimOwnerPrefix)]);
        yield* sibling.untilReady;
        expect(yield* delivery(a1.deliveryId)).toMatchObject({
          attempts: 1,
          claimedBy: inFlight.claimedBy,
          status: 'processing',
        });

        // After the lease: the restarted owner reclaims and settles; the handler runs again.
        const partyThird = yield* startWorker(logs, 'party#3', partyWorker, partyEnvironment(compositionUrl));
        yield* untilDone(a1.deliveryId);
        yield* partyThird.untilReady;
        const reclaimed = yield* claims(a1.deliveryId);
        expect(reclaimed.map((row) => row.claimed_by)).toEqual([
          inFlight.claimedBy,
          expect.stringContaining(partyThird.claimOwnerPrefix),
        ]);
        expect(Number(reclaimed[1]?.claimed_at_ms)).toBeGreaterThanOrEqual(Number(reclaimed[0]?.expires_ms));
        expect(Number(reclaimed[0]?.expires_ms) - Number(reclaimed[0]?.claimed_at_ms)).toBe(LEASE_MS);
        expect(yield* delivery(a1.deliveryId)).toMatchObject({ attempts: 2, status: 'done' });
        const attempts = yield* database
          .select({ error: outboxAttempts.errorMessage })
          .from(outboxAttempts)
          .where(eq(outboxAttempts.outboxDeliveryId, a1.deliveryId))
          .orderBy(asc(outboxAttempts.startedAt));
        expect(attempts).toEqual([{ error: 'Outbox Worker lease expired before completion' }, { error: null }]);
        // The effect is an idempotent upsert on the Party's unique search key, so a row count cannot show a
        // duplicate. What the redelivery shows is that the upsert succeeds again and advances that row's version.
        const [effectAfterRecovery] = yield* projection(a1.partyId);
        expect(effectAfterRecovery?.title).toBe('Witness a1');
        expect(effectAfterRecovery?.version).toBeGreaterThan(effectBeforeKill?.version ?? 0n);
        // No lost work: every Party has its document.
        const documents = yield* database
          .select({ resourceId: searchIndexEntries.sourceResourceId })
          .from(searchIndexEntries)
          .where(eq(searchIndexEntries.tenantId, partyTenant));
        expect(documents.map(({ resourceId }) => resourceId).toSorted()).toEqual(
          [a0.partyId, a1.partyId, a2.partyId].toSorted(),
        );
        yield* sibling.untilReady;
        expect(yield* sibling.child.isRunning).toBe(true);

        // Drain (a deployment's stop, not a crash) with the same acknowledgement in flight.
        const drainLocked = yield* Deferred.make<null>();
        const drainUnlock = yield* Deferred.make<null>();
        const drainHolder = yield* database
          .transaction((transaction) =>
            transaction
              .select({ tenantId: tenants.tenantId })
              .from(tenants)
              .where(eq(tenants.tenantId, partyTenant))
              .for('no key update')
              .pipe(Effect.andThen(Deferred.succeed(drainLocked, null)), Effect.andThen(Deferred.await(drainUnlock))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(drainLocked);
        const a3 = yield* enqueueParty('a3');
        const a4 = yield* enqueueParty('a4');
        yield* eventually(
          'the draining worker acknowledgement waiting on the held row',
          blockedBackends.pipe(Effect.map(({ waiting }) => waiting > 0)),
        );
        yield* partyThird.child.kill({ forceKillAfter: '40 seconds', killSignal: 'SIGTERM' }).pipe(Effect.forkScoped);
        yield* eventually(
          'the host reporting the shutdown signal',
          partyThird.output.pipe(Effect.map((text) => text.includes('received SIGTERM; shutting down'))),
        );
        yield* Deferred.succeed(drainUnlock, null);
        yield* Fiber.join(drainHolder);
        expect(Number(yield* partyThird.child.exitCode)).toBe(0);
        yield* eventually(
          'the drained worker transactions ending',
          blockedBackends.pipe(Effect.map(({ open }) => open === 0)),
        );
        // Nothing is lost or claimed anew by the stopping process: the claimed delivery is settled or still its
        // own durable claim, and the untouched one stays pending.
        const drained = yield* delivery(a3.deliveryId);
        yield* Console.info(`Drain left a3 ${drained.status} attempts=${drained.attempts}`);
        expect(['done', 'processing']).toContain(drained.status);
        expect(drained.attempts).toBe(1);
        expect(yield* delivery(a4.deliveryId)).toMatchObject({ attempts: 0, claimedBy: null, status: 'pending' });
        yield* sibling.untilReady;

        // The successor drains what stayed; a claim the stopped process kept is reclaimed after its lease.
        const partyFourth = yield* startWorker(logs, 'party#4', partyWorker, partyEnvironment(compositionUrl));
        yield* untilDone(a4.deliveryId);
        yield* eventually(
          'the drained delivery settled',
          delivery(a3.deliveryId).pipe(Effect.map(({ status }) => status === 'done')),
          '45 seconds',
        );
        yield* partyFourth.untilReady;
        expect((yield* projection(a3.partyId)).map(({ title }) => title)).toEqual(['Witness a3']);
        expect((yield* projection(a4.partyId)).map(({ title }) => title)).toEqual(['Witness a4']);

        const ledger = yield* database.execute<{
          readonly at: string;
          readonly attempts_count: number;
          readonly claimed_by: string | null;
          readonly delivery_id: string;
          readonly status: string;
        }>(
          sql`select delivery_id, status, claimed_by, attempts_count, claimed_at::text as at
            from public.witness_claim_ledger order by sequence`,
          'objects',
        );
        yield* Console.info(
          [
            `Claim ledger at ${sourceRevision} (lease of a1 ends ${leaseEnd}):`,
            `party#1 ${partyFirst.child.pid}, party#2 ${partySecond.child.pid}, party#3 ${partyThird.child.pid}, privacy#1 ${sibling.child.pid}`,
            ...ledger.map(
              (row) =>
                `${names.get(row.delivery_id)} ${row.status} attempts=${row.attempts_count} claimedAt=${row.at ?? '-'} claimedBy=${row.claimed_by?.split(':').slice(0, 2).join(':') ?? '-'}`,
            ),
          ].join('\n'),
        );
      }).pipe(Effect.tapCause(() => printLogs));
    }).pipe(Effect.provide(services)),
  540_000,
);
