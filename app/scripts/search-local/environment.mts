import { Console, Duration, Effect, FileSystem, Path, Schedule, Schema, Stream } from 'effect';
import { HttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { ownerRefused, stepFailed } from './outcomes.mts';
import type { HarnessStepError } from './outcomes.mts';

/*
 * Brings up main's own local development setup (app/DEVELOPMENT.md, app/docker-compose.yml): the PostgreSQL and
 * SpiceDB containers, the local environment values, the migrations, the fixed Local Tenant, then the Shell, every
 * owner the run seeds or searches, and the combined outbox worker host, which also runs the Commerce Search worker. Each owner runs through its
 * own `pnpm dev:<owner>` script, exactly as a developer runs it; the harness owns those processes for the run and
 * stops them when it ends.
 */

const PHASE = 'environment';

/** The owners a search run needs, by topology id; their `dev:<id>` scripts exist in app/package.json. */
export const SEARCH_LOCAL_OWNERS = [
  'party-registry',
  'commerce-customer-context',
  'commerce-market-catalog',
  'catalog',
  'pricing',
  'payment-term-catalog',
  'price-group-catalog',
  'storefront-registry',
  'assortment',
  'tax',
  'projects',
  'content',
  'commerce-search',
  'commerce-storefront-api',
] as const;
export type SearchLocalOwner = (typeof SEARCH_LOCAL_OWNERS)[number];

/** One-shot preparation commands of main's local setup, in order. */
const PREPARATION: readonly (readonly [string, readonly string[]])[] = [
  ['docker', ['compose', 'up', '--detach', '--wait', 'ontos-db', 'ontos-spicedb']],
  ['pnpm', ['env:local:ensure']],
  ['pnpm', ['spicedb:tls:local']],
  ['pnpm', ['db:migrate']],
  ['pnpm', ['local:initialize']],
];

const runOnce = (root: string, command: string, args: readonly string[]) =>
  Effect.gen(function* runPreparation() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const label = [command, ...args].join(' ');
    const exitCode = yield* spawner
      .exitCode(
        ChildProcess.make(command, [...args], { cwd: root, extendEnv: true, stderr: 'inherit', stdout: 'inherit' }),
      )
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, label, 'local development setup', error.message)));
    if (exitCode !== 0) {
      return yield* stepFailed(PHASE, label, 'exit code 0', `exit code ${String(exitCode)}`);
    }
    return label;
  });

export const prepareLocalEnvironment = (root: string) =>
  Effect.forEach(PREPARATION, ([command, args]) => runOnce(root, command, args), { concurrency: 1 });

const TopologySchema = Schema.Struct({
  verticals: Schema.Array(
    Schema.Struct({
      api: Schema.Struct({
        bff: Schema.Struct({ prefix: Schema.String }),
        readiness: Schema.Struct({ endpoint: Schema.String }),
      }),
      id: Schema.String,
    }),
  ),
});

const OverlayPortsSchema = Schema.Struct({ ports: Schema.Record(Schema.String, Schema.Int) });

/**
 * The readiness URL of each owner as the topology declares it, on the owner's own development port (the development
 * overlay): local development serves every owner on its own origin, and the Shell does not proxy owner APIs.
 */
export const readinessPaths = (root: string) =>
  Effect.gen(function* readTopology() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const read = (file: string) =>
      fileSystem
        .readFileString(path.join(root, file))
        .pipe(Effect.mapError(() => stepFailed(PHASE, 'topology', `a readable ${file}`, 'unreadable')));
    const topology = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TopologySchema))(
      yield* read('topology/reference-topology.json'),
    ).pipe(Effect.mapError(() => stepFailed(PHASE, 'topology', 'the topology schema', 'an invalid topology')));
    const { ports } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OverlayPortsSchema))(
      yield* read('topology/local-overlays/development.json'),
    ).pipe(
      Effect.mapError(() => stepFailed(PHASE, 'topology', 'the development overlay schema', 'an invalid overlay')),
    );
    return new Map(
      topology.verticals.flatMap(({ api, id }) => {
        const port = ports[id];
        return port === undefined
          ? []
          : [[id, `http://localhost:${String(port)}${api.bff.prefix}${api.readiness.endpoint}`] as const];
      }),
    );
  });

/**
 * Starts the long-running processes inside the caller's scope: the Shell, each owner and the combined outbox worker
 * host (it runs the Commerce Search worker too). Their output goes to stderr so stdout stays one JSON outcome per line.
 */
export const startOwners = (root: string, owners: readonly SearchLocalOwner[]) =>
  Effect.gen(function* startProcesses() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const commands: readonly (readonly [string, readonly string[]])[] = [
      ['pnpm', ['dev:shell']],
      ...owners.map((owner): readonly [string, readonly string[]] => ['pnpm', [`dev:${owner}`]]),
      // The combined host also runs Commerce Search's projection worker (its entry is hosted there).
      ['pnpm', ['dev:outbox-worker-host']],
    ];
    for (const [command, args] of commands) {
      const label = [command, ...args].join(' ');
      const handle = yield* spawner
        .spawn(ChildProcess.make(command, [...args], { cwd: root, extendEnv: true, stderr: 'inherit', stdout: 'pipe' }))
        .pipe(Effect.mapError((error) => ownerRefused(PHASE, label, 'local development setup', error.message)));
      yield* handle.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Console.error(chunk)),
        Effect.ignore,
        Effect.forkScoped,
      );
    }
    return commands.length;
  });

const probeReady = (url: string) =>
  Effect.gen(function* probe() {
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    return yield* client.get(url);
  });

/** Waits until the Shell and every owner answer their readiness endpoint, within `timeout`. */
export const awaitReadiness = (
  shellOrigin: string,
  paths: ReadonlyMap<string, string>,
  owners: readonly SearchLocalOwner[],
  timeout: Duration.Duration,
): Effect.Effect<number, HarnessStepError, HttpClient.HttpClient> =>
  Effect.gen(function* awaitOwners() {
    const targets = [
      ['shell-super-app', '/shell-super-app-api/auth/session'] as const,
      ...owners.map((owner) => [owner, paths.get(owner) ?? `/${owner}-api/${owner}/readiness`] as const),
    ];
    // An owner URL is absolute (its own development origin); the Shell's is a path on the Shell origin.
    const attempts = Math.max(1, Math.ceil(Duration.toSeconds(timeout) / 2));
    for (const [owner, readinessPath] of targets) {
      const url = new URL(readinessPath, shellOrigin).toString();
      // The Shell's session read answers 401 without a session, which still proves the Shell is serving.
      const reachable =
        owner === 'shell-super-app'
          ? HttpClient.HttpClient.pipe(Effect.flatMap((client) => client.get(url)))
          : probeReady(url);
      yield* reachable.pipe(
        Effect.retry({ schedule: Schedule.spaced(Duration.seconds(2)), times: attempts }),
        Effect.mapError(() =>
          stepFailed(PHASE, `readiness ${owner}`, `${url} answers within ${Duration.format(timeout)}`, 'no answer'),
        ),
      );
    }
    return targets.length;
  });
