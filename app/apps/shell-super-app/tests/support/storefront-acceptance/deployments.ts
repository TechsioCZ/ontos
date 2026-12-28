import {
  Config,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import type { DeploymentFixture } from './fixtures.ts';
import { deploymentProfileOf } from './profiles.ts';
import type { DeploymentEndpoints, DeploymentIdentity } from './profiles.ts';
import { sha256Hex, sha256OfBytes } from './digest.ts';
import { headerValue, rawRequest } from './raw-http.ts';
import type { RawResponse } from './raw-http.ts';
import type { WorldClient } from './world.ts';
import { fileURLToPath } from 'node:url';

/*
 * The storefront deployments of the composed world: the reference Storefront Application built once, then served once
 * per deployment fixture, each as its own `modern serve` process on its own loopback port with its own deployment
 * profile and the client credentials its Tenant's Registry holds. The processes only read the one build output, so they
 * share no cache and no build step, and the application runs as the release build it ships as. A request reaches one by
 * its `*.localhost` Host header over the loopback port, as a browser that maps `*.localhost` to loopback would send it.
 *
 * A deployment counts as serving only when it is proven to be this run's own process: it printed the port it was given,
 * it is still running, and it answers as the guard of its own profile does. A process that merely answers on a port,
 * whatever it is, does not count. What a child printed is kept, so a deployment that fails to start says why.
 */

const net = process.getBuiltinModule('node:net');

export const APPLICATION_DIRECTORY = fileURLToPath(new URL('../../../../storefront-reference/', import.meta.url));
const BUILD_OUTPUT = 'dist/server/modern.server.js';
const BUILD_TIMEOUT = Duration.minutes(10);
const READY_TIMEOUT = Duration.seconds(90);
/** How much of a child's output a failure message and the run's logs keep. */
const TAIL_CHARACTERS = 4000;
const CAPTURE_LIMIT = 2_000_000;
/** The credentials the build is given so that it can scan its own bundle; no served file may hold them. */
export const BUILD_CLIENT_ID = 'acceptance-build-client-id';
export const BUILD_CLIENT_SECRET = 'acceptance-build-client-secret';
/** The ANSI escapes of a terminal; stripped so a log and a port line read as text. */
const ANSI = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*[A-Za-z]`, 'gu');

export class DeploymentStartupFailure extends Schema.TaggedError<DeploymentStartupFailure>()(
  'DeploymentStartupFailure',
  { port: Schema.optional(Schema.Number), reason: Schema.String },
) {
  // The reason is the message: a run that dies of this error names why in its first line.
  override get message() {
    return this.reason;
  }
}

/** What a child process printed: the whole of it up to a limit, and the tail a failure message quotes. */
export interface ChildOutput {
  readonly all: () => string;
  readonly append: (chunk: string) => void;
  readonly tail: () => string;
}

export const childOutputBuffer = (): ChildOutput => {
  let text = '';
  return {
    all: () => text,
    append: (chunk) => {
      text = (text + chunk.replaceAll(ANSI, '')).slice(-CAPTURE_LIMIT);
    },
    tail: () => text.slice(-TAIL_CHARACTERS),
  };
};

export interface StartedDeployment {
  readonly client: WorldClient;
  readonly fixture: DeploymentFixture;
  /** The Host header a request states for a host of the deployment, port included as a browser would send it. */
  readonly hostHeader: (host: string) => string;
  /** Everything the deployment's process printed so far; a leak scan reads it as a log surface. */
  readonly output: ChildOutput;
  readonly port: number;
  /** The profile the deployment was started with, as the JSON it received. */
  readonly profile: string;
}

/** The first loopback port of a run. Unset, free ports are taken from the system; a suite on a shared machine may pin one. */
const portBase = Config.Number('ONTOS_STOREFRONT_ACCEPTANCE_PORT_BASE').pipe(Config.option);
/** `build` (default) builds the application for this run; `reuse` serves the build output already in the checkout. */
const buildMode = Config.String('ONTOS_STOREFRONT_ACCEPTANCE_BUILD').pipe(Config.withDefault('build'));

const BoundAddressSchema = Schema.Struct({ port: Schema.Number });

/** Binds a loopback port to prove it is free (port 0 asks the system for one) and returns the port. */
const claimPort = (port: number) =>
  Effect.callback<number, DeploymentStartupFailure>((resume) => {
    const server = net.createServer();
    server.once('error', (cause) => {
      resume(
        Effect.fail(
          new DeploymentStartupFailure({ port, reason: `Loopback port ${port} is not free: ${cause.message}` }),
        ),
      );
    });
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = Option.match(Schema.decodeUnknownOption(BoundAddressSchema)(address), {
        onNone: () => port,
        onSome: (found) => found.port,
      });
      server.close(() => {
        resume(Effect.succeed(bound));
      });
    });
  });

/** `count` distinct free loopback ports: consecutive from the configured base, or any the system hands out. */
export const allocatePorts = Effect.fn('AcceptanceDeployments.allocatePorts')(function* allocatePorts(count: number) {
  const base = yield* portBase;
  const ports: number[] = [];
  for (let index = 0; index < count; index += 1) {
    let claimed = yield* claimPort(Option.match(base, { onNone: () => 0, onSome: (first) => first + index }));
    while (ports.includes(claimed)) {
      claimed = yield* claimPort(0);
    }
    ports.push(claimed);
  }
  return ports;
});

const quote = (output: ChildOutput) => {
  const tail = output.tail().trim();
  return tail === '' ? 'it printed nothing' : `its last output:\n${tail}`;
};

interface EndingCommand {
  readonly args: readonly string[];
  readonly directory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly what: string;
}

/** One command of the run that ends by itself: what it exited with and everything it printed. */
export const runCommand = Effect.fn('AcceptanceDeployments.runCommand')(function* runCommand(command: EndingCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = childOutputBuffer();
  const code = yield* Effect.scoped(
    Effect.gen(function* run() {
      const child = yield* spawner.spawn(
        ChildProcess.make(command.executable, [...command.args], {
          cwd: command.directory,
          env: command.environment,
          extendEnv: true,
          stderr: 'pipe',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      );
      const collected = yield* Stream.runForEach(Stream.decodeText(Stream.merge(child.stdout, child.stderr)), (chunk) =>
        Effect.sync(() => {
          output.append(chunk);
        }),
      ).pipe(Effect.forkScoped);
      const exited = yield* child.exitCode.pipe(
        Effect.timeoutOrElse({
          duration: BUILD_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new DeploymentStartupFailure({
                reason: `${command.what} ran longer than ten minutes; ${quote(output)}`,
              }),
            ),
        }),
        Effect.mapError((failure) =>
          Schema.is(DeploymentStartupFailure)(failure)
            ? failure
            : new DeploymentStartupFailure({ reason: failure.message }),
        ),
      );
      yield* Fiber.join(collected).pipe(Effect.ignore);
      return exited;
    }),
  );
  return { code: Number(code), output };
});

/** A command that has to succeed: the build, a migration, a publication. A failure quotes its output. */
export const runToEnd = Effect.fn('AcceptanceDeployments.runToEnd')(function* runToEnd(command: EndingCommand) {
  const { code, output } = yield* runCommand(command);
  if (code !== 0) {
    return yield* new DeploymentStartupFailure({
      reason: `${command.what} exited with ${code}; ${quote(output)}`,
    });
  }
  return output;
});

/** Builds the application once for the run, or confirms the build output of the checkout when asked to reuse it. */
export const buildApplication = Effect.fn('AcceptanceDeployments.build')(function* buildApplication() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mode = yield* buildMode;
  const built = yield* fileSystem.exists(path.join(APPLICATION_DIRECTORY, BUILD_OUTPUT)).pipe(Effect.orDie);
  if (mode !== 'build' && mode !== 'reuse') {
    return yield* new DeploymentStartupFailure({
      reason: `ONTOS_STOREFRONT_ACCEPTANCE_BUILD is "build" or "reuse", not "${mode}"`,
    });
  }
  if (mode === 'reuse') {
    return built
      ? ('reused the build output of the checkout' as const)
      : yield* new DeploymentStartupFailure({
          reason: `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse, but ${BUILD_OUTPUT} does not exist`,
        });
  }
  yield* runToEnd({
    args: ['build', '--deploy-target', 'node'],
    directory: APPLICATION_DIRECTORY,
    environment: {
      // The run's own environment says `test`, which would build a development bundle that nobody ships.
      NODE_ENV: 'production',
      // The build needs a client id and secret to scan its bundle for; these are values only this build knows.
      ONTOS_CI_TYPECHECK_SEPARATE: '1',
      ONTOS_STOREFRONT_CLIENT_ID: BUILD_CLIENT_ID,
      ONTOS_STOREFRONT_CLIENT_SECRET: BUILD_CLIENT_SECRET,
    },
    executable: './node_modules/.bin/modern',
    what: 'The application build',
  });
  return (yield* fileSystem.exists(path.join(APPLICATION_DIRECTORY, BUILD_OUTPUT)).pipe(Effect.orDie))
    ? ('built in this run' as const)
    : yield* new DeploymentStartupFailure({ reason: `The build finished but ${BUILD_OUTPUT} does not exist` });
});

/** Every file of the client build, as the path a deployment serves it under. */
export const clientFilesOfBuild = Effect.fn('AcceptanceDeployments.clientFiles')(function* clientFiles() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(APPLICATION_DIRECTORY, 'dist/static');
  const entries = yield* fileSystem.readDirectory(root, { recursive: true }).pipe(Effect.orDie);
  const listed = yield* Effect.forEach(
    entries,
    (entry) =>
      fileSystem.stat(path.join(root, entry)).pipe(
        Effect.map(({ type }) => ({ entry, type })),
        Effect.orDie,
      ),
    { concurrency: 8 },
  );
  return listed
    .filter(({ type }) => type === 'File')
    .map(({ entry }) => `/static/${encodeURI(entry.split(path.sep).join('/'))}`)
    .toSorted();
});

/**
 * The digests of the build output the deployments serve: of every client file, by the path it is served under, and one
 * digest of the whole output, so a report names the build it judged and not only the commit.
 */
export const digestsOfBuild = Effect.fn('AcceptanceDeployments.digests')(function* digestsOfBuild() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(APPLICATION_DIRECTORY, 'dist');
  const entries = yield* fileSystem.readDirectory(root, { recursive: true }).pipe(Effect.orDie);
  const files = yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* digestOfEntry() {
        const file = path.join(root, entry);
        const { type } = yield* fileSystem.stat(file);
        if (type !== 'File') {
          return [];
        }
        const digest = yield* sha256OfBytes(new Uint8Array(yield* fileSystem.readFile(file)));
        return [[entry.split(path.sep).join('/'), digest] as const];
      }).pipe(Effect.orDie),
    { concurrency: 8 },
  );
  const listed = files.flat().toSorted(([left], [right]) => left.localeCompare(right));
  const buildDigest = yield* sha256Hex(listed.map(([name, digest]) => `${name} ${digest}`).join('\n'));
  const clientDigests: ReadonlyMap<string, string> = new Map(
    listed
      .filter(([name]) => name.startsWith('static/'))
      .map(([name, digest]) => [`/${encodeURI(name)}`, digest] as const),
  );
  return { buildDigest, clientDigests };
});

const LISTENING = /Local:\s+https?:\/\/[^\s/:]+:(?<port>\d+)/u;

/** The security headers the guard sets on every answer it gives; a process that is not the guard does not set them. */
const guardHeaders = (response: RawResponse) =>
  headerValue(response, 'x-content-type-options') === 'nosniff' &&
  (headerValue(response, 'content-security-policy') ?? '').includes("frame-ancestors 'none'") &&
  headerValue(response, 'x-powered-by') === undefined;

/**
 * Proves the process on `port` is the deployment this run started and not something else that answers there: a host the
 * profile does not approve is refused by the guard (404 with its security headers), and a host it approves is answered
 * by the same guard. A foreign process, a development server or the process of another run does neither.
 */
const proveOwnProcess = Effect.fn('AcceptanceDeployments.proveOwnProcess')(function* proveOwnProcess(
  fixture: DeploymentFixture,
  port: number,
  output: ChildOutput,
) {
  const [approved] = fixture.hosts;
  const stranger = `unapproved-${globalThis.crypto.randomUUID().slice(0, 8)}.localhost`;
  const refused = yield* rawRequest({ host: stranger, path: '/', port, timeoutMillis: 10_000 }).pipe(
    Effect.mapError(
      (error) =>
        new DeploymentStartupFailure({
          reason: `${fixture.id} did not answer on port ${port}: ${error.reason}; ${quote(output)}`,
        }),
    ),
  );
  if (refused.status !== 404 || !guardHeaders(refused)) {
    return yield* new DeploymentStartupFailure({
      reason: `The process on port ${port} is not the guard of ${fixture.id}: a host it does not approve got ${refused.status} (404 with the guard's headers expected); ${quote(output)}`,
    });
  }
  const answered = yield* rawRequest({
    host: approved ?? 'localhost',
    path: '/',
    port,
    timeoutMillis: 10_000,
  }).pipe(
    Effect.mapError(
      (error) =>
        new DeploymentStartupFailure({ reason: `${fixture.id} did not answer for its own host: ${error.reason}` }),
    ),
  );
  if (!guardHeaders(answered)) {
    return yield* new DeploymentStartupFailure({
      reason: `${fixture.id} answered its own host ${approved ?? ''} without the guard's headers; ${quote(output)}`,
    });
  }
  return yield* Effect.void;
});

/** Starts one deployment and returns when it is proven to serve; its process ends with the scope. */
export const startDeployment = Effect.fn('AcceptanceDeployments.start')(function* startDeployment(
  fixture: DeploymentFixture,
  client: WorldClient,
  identity: DeploymentIdentity,
  endpoints: DeploymentEndpoints,
  port: number,
  outputs: { id: string; output: ChildOutput }[],
  environment: Readonly<Record<string, string>> = {},
  previousOutput?: ChildOutput,
  /** The profile of the deployment when it is not the one the D25 fixtures state, e.g. a plain-http `localhost` origin. */
  profileOf: typeof deploymentProfileOf = deploymentProfileOf,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const profile = JSON.stringify(profileOf(fixture, identity, endpoints));
  const output = childOutputBuffer();
  if (previousOutput === undefined) {
    outputs.push({ id: fixture.id, output });
  }
  const child = yield* spawner.spawn(
    ChildProcess.make('./node_modules/.bin/modern', ['serve'], {
      cwd: APPLICATION_DIRECTORY,
      env: {
        ...environment,
        NODE_ENV: 'production',
        ONTOS_STOREFRONT_CLIENT_ID: client.principalId,
        ONTOS_STOREFRONT_CLIENT_SECRET: client.secret,
        ONTOS_STOREFRONT_DEPLOYMENT_PROFILE: profile,
        STOREFRONT_PORT: String(port),
      },
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    }),
  );
  const listening = yield* Deferred.make<number>();
  yield* Stream.runForEach(Stream.decodeText(Stream.merge(child.stdout, child.stderr)), (chunk) =>
    Effect.gen(function* collect() {
      output.append(chunk);
      previousOutput?.append(chunk);
      const announced = LISTENING.exec(output.all())?.groups?.['port'];
      if (announced !== undefined) {
        yield* Deferred.succeed(listening, Number(announced));
      }
    }),
  ).pipe(Effect.forkScoped);
  // The child either announces its port or ends: whichever comes first decides, and neither is waited for blindly.
  const exitedEarly = child.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new DeploymentStartupFailure({
          reason: `${fixture.id} exited with ${code} before it served; ${quote(output)}`,
        }),
      ),
    ),
    Effect.mapError((failure) =>
      Schema.is(DeploymentStartupFailure)(failure)
        ? failure
        : new DeploymentStartupFailure({ reason: failure.message }),
    ),
  );
  const announced = yield* Effect.raceFirst(Deferred.await(listening), exitedEarly).pipe(
    Effect.timeoutOrElse({
      duration: READY_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new DeploymentStartupFailure({
            reason: `${fixture.id} did not announce its port in 90 seconds; ${quote(output)}`,
          }),
        ),
    }),
  );
  if (announced !== port) {
    return yield* new DeploymentStartupFailure({
      reason: `${fixture.id} announced port ${announced}, not the ${port} it was given; ${quote(output)}`,
    });
  }
  yield* proveOwnProcess(fixture, port, output);
  return {
    client,
    fixture,
    hostHeader: (host: string) => host,
    output,
    port,
    profile,
  } satisfies StartedDeployment;
});

export interface DeploymentEntry {
  readonly client: WorldClient;
  /** Additional variables for the deployment process. */
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly fixture: DeploymentFixture;
  readonly identity: DeploymentIdentity;
}

/** Starts every deployment concurrently, each on its own port, over the one build of the application. */
export const startDeployments = Effect.fn('AcceptanceDeployments.startAll')(function* startDeployments(
  entries: readonly DeploymentEntry[],
  endpoints: DeploymentEndpoints,
  outputs: { id: string; output: ChildOutput }[],
  profileOf: typeof deploymentProfileOf = deploymentProfileOf,
) {
  const ports = yield* allocatePorts(entries.length);
  const parent = yield* Effect.scope;
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  // Each deployment has its own port, process, credentials and scope: restarting one never touches another.
  const started = yield* Effect.forEach(
    entries,
    (entry, index) =>
      Effect.gen(function* startOne() {
        const { client, environment, fixture, identity } = entry;
        let scope = yield* Scope.fork(parent);
        const port = ports[index] ?? 0;
        const start = (previous?: ChildOutput) =>
          startDeployment(fixture, client, identity, endpoints, port, outputs, environment, previous, profileOf).pipe(
            Scope.provide(scope),
          );
        const deployment = yield* start();
        const restart = Effect.gen(function* restartProcess() {
          yield* Scope.close(scope, Exit.void);
          scope = yield* Scope.fork(parent);
          yield* start(deployment.output);
        }).pipe(Effect.mapError(String), Effect.provide(services));
        return { deployment, restart };
      }),
    { concurrency: 'unbounded', discard: false },
  );
  const deployments = started.map(({ deployment }) => deployment);
  const restarts = new Map<string, Effect.Effect<void, string>>(
    started.map(({ deployment, restart }) => [deployment.fixture.id, restart]),
  );
  return {
    deployments,
    restart: (id: string) => restarts.get(id) ?? Effect.fail(`Unknown deployment ${id}`),
  };
});
