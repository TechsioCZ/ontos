import { ONTOS_MODULE_CONTRACT_PATH, OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import type { OntosModuleDeploymentContract } from '@app/core-runtime';
import { NodeSocket, NodeSocketServer } from '@effect/platform-node';
import { Config, Effect, FileSystem, Option, Ref, Schedule, Schema, Stream } from 'effect';
import { HttpClient } from 'effect/http';
import { NetAddress } from 'effect/net';
import { ChildProcess } from 'effect/process';

import { c14AppRoot } from './symmy-c14-product-runtime.mts';

export class ContentAcceptanceUnavailable extends Schema.TaggedError<ContentAcceptanceUnavailable>()(
  'ContentAcceptanceUnavailable',
  { reason: Schema.String },
) {}

const ApiRoutesSchema = Schema.fromJsonString(
  Schema.Struct({
    routes: Schema.Array(Schema.Struct({ isApi: Schema.optionalKey(Schema.Boolean), urlPath: Schema.String })),
  }),
);

/** The published deployment document of one built owner; none of the owner's source is read. */
export const publishedContract = Effect.fn('ContentAcceptance.publishedContract')(function* publishedContract(
  vertical: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(`${c14AppRoot}/verticals/${vertical}/dist/public/.well-known/ontos-module-manifest.json`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))));
});

const redacted = (value: string) =>
  value
    .replaceAll(/(?<scheme>\b\w+:\/\/)[^\s/@]+@/gu, '$<scheme>[redacted]@')
    .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[redacted]');

/**
 * One built owner as it is deployed: the Node server of its `.output`, in its own process with only the environment
 * given here. It is ready once it serves the published contract of the very build the composition names.
 */
export const startCompiledOwner = Effect.fn('ContentAcceptance.startCompiledOwner')(
  function* startCompiledOwner(input: {
    readonly contract: OntosModuleDeploymentContract;
    readonly environment: Readonly<Record<string, string>>;
    readonly port: number;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const { appId, buildMarker } = input.contract.deployment;
    const directory = `${c14AppRoot}/verticals/${appId}`;
    const { routes } = yield* fs
      .readFileString(`${directory}/.output/route.json`)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ApiRoutesSchema)));
    const prefix = routes.find(({ isApi }) => isApi === true)?.urlPath;
    if (prefix === undefined) {
      return yield* new ContentAcceptanceUnavailable({ reason: `${appId} is not built with an API` });
    }
    const child = yield* ChildProcess.make('node', ['.output/index.js'], {
      cwd: directory,
      env: {
        APP_ENV_PATH: '/dev/null',
        NODE_ENV: 'production',
        PATH: yield* Config.String('PATH'),
        PORT: String(input.port),
        ...input.environment,
      },
      extendEnv: false,
      forceKillAfter: '3 seconds',
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    });
    const output = yield* Ref.make('');
    yield* Effect.forEach([child.stdout, child.stderr], (stream) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Ref.update(output, (previous) => redacted(previous + chunk).slice(-8192))),
        Effect.forkScoped,
      ),
    );
    const origin = `http://127.0.0.1:${input.port}`;
    const client = yield* HttpClient.HttpClient;
    const served = yield* client.get(`${origin}${ONTOS_MODULE_CONTRACT_PATH}`).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)),
      Effect.timeout('2 seconds'),
      Effect.retry({ schedule: Schedule.spaced('250 millis'), times: 80 }),
      Effect.catch(() =>
        Ref.get(output).pipe(
          Effect.flatMap((text) => new ContentAcceptanceUnavailable({ reason: `${appId} did not start: ${text}` })),
        ),
      ),
    );
    if (served.deployment.buildMarker !== buildMarker) {
      return yield* new ContentAcceptanceUnavailable({ reason: `${appId} serves another build than was published` });
    }
    return { baseUrl: `${origin}${prefix}` };
  },
);

/**
 * CONTROLLED FAULT INJECTION. A relay that delivers a request and loses its answer: the service receives every byte,
 * and the connection is dropped as soon as the service starts to answer, so the client learns nothing of the outcome.
 */
export const answerLosingRelay = Effect.fn('ContentAcceptance.answerLosingRelay')(function* answerLosingRelay(
  port: number,
) {
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
  const lost = yield* Ref.make(0);
  const accepted = Effect.serviceOption(NodeSocket.NetSocket);
  yield* server
    .run((client) =>
      Effect.gen(function* relay() {
        const upstream = yield* NodeSocket.makeNet({ host: '127.0.0.1', port });
        const reader = yield* client.reader;
        const writer = yield* upstream.writer;
        const outbound = reader.pull.pipe(Effect.flatMap(writer.writeAll), Effect.forever);
        const firstAnswer = (yield* upstream.reader).pull.pipe(Effect.andThen(Ref.update(lost, (count) => count + 1)));
        yield* Effect.raceFirst(outbound, firstAnswer);
        const connection = yield* accepted;
        yield* Effect.sync(() => Option.getOrUndefined(connection)?.destroy());
      }).pipe(Effect.scoped, Effect.ignore),
    )
    .pipe(Effect.forkScoped);
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* new ContentAcceptanceUnavailable({ reason: 'The relay must bind one loopback TCP server' });
  }
  return { answersLost: Ref.get(lost), origin: `http://127.0.0.1:${server.address.port}` };
});
