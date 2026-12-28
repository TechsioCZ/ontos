import { ChildProcess } from 'effect/process';
import { CatalogResponseSchema } from '../support/price-group-current-receiver.fixture.ts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices, NodeSocket } from '@effect/platform-node';
import { Effect, Fiber, FileSystem, Layer, Option, Schema, Stream } from 'effect';
import { Digest } from 'effect/crypto';
import { Socket } from 'effect/socket';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';
import {
  describePriceGroupTemporalOwner,
  openPriceGroupTemporalChannel,
  guardPriceGroupTemporalSocketPath,
  makePriceGroupTemporalComposition,
  priceGroupTemporalLines,
  priceGroupTemporalProtocol,
  PriceGroupTemporalResponseSchema,
  TemporalFixtureUnavailable,
  catalogInputFrameLimitStage,
  failure as transportFailure,
  receivePriceGroupTemporalReply,
  receiverExitedStage,
} from '../support/price-group-temporal-protocol.ts';

const catalogVersion = 'ontos.price-group-current.fixture.v1';
const limitFrame = { stage: catalogInputFrameLimitStage, type: 'FAILED', version: priceGroupTemporalProtocol } as const;
const businessCode = 'price_group_not_found';

const verify = <A, I>(schema: Schema.Codec<A, I>, version: string, wrongVersion: string) =>
  Effect.gen(function* verifyHop() {
    const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' });
    const frame = { ...limitFrame, version };
    expect(yield* decode(frame)).toEqual(frame);
    const invalid = yield* Effect.forEach(
      [
        { ...frame, code: businessCode },
        { ...frame, extra: true },
        { ...frame, version: wrongVersion },
      ],
      (input) => decode(input).pipe(Effect.flip),
    );
    expect(invalid.every(Schema.isSchemaError)).toBe(true);
    const business = { ...frame, code: businessCode, stage: 'MUTATION_NOT_FOUND' };
    expect(yield* decode(business)).toEqual(business);
  });

it.effect('decodes only the exact frame-limit variant at both receive hops', () =>
  Effect.gen(function* decodeTerminalResponses() {
    yield* verify(CatalogResponseSchema, catalogVersion, priceGroupTemporalProtocol);
    yield* verify(PriceGroupTemporalResponseSchema, priceGroupTemporalProtocol, catalogVersion);
  }),
);

const responseSchema = Schema.Struct({ type: Schema.Literal('STOPPED') });
it.layer(
  NodeChildProcessSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer)),
)('Price Group private Unix transport #1248', (suite) => {
  suite.effect('consumes the terminal response before classifying an already exited peer', () =>
    Effect.gen(function* classifyExitedPeer() {
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(PriceGroupTemporalResponseSchema))(limitFrame);
      yield* Effect.forEach(
        [
          { line: `${encoded}\n`, stage: catalogInputFrameLimitStage },
          { line: '', stage: receiverExitedStage },
          { line: '{}\n', stage: 'private-response-decode' },
        ],
        ({ line, stage }) =>
          Effect.scoped(
            Effect.gen(function* runPeer() {
              const channel = yield* openPriceGroupTemporalChannel(PriceGroupTemporalResponseSchema);
              const child = yield* ChildProcess.make(process.execPath, [
                '-e',
                "const socket = require('node:net').createConnection(process.argv[1]); socket.on('connect', () => socket.end(process.argv[2]));",
                channel.socketPath,
                line,
              ]);
              yield* channel.awaitPeer;
              expect(Number(yield* child.exitCode)).toBe(0);
              expect(yield* child.isRunning).toBe(false);
              expect(
                yield* receivePriceGroupTemporalReply(channel.next, child.isRunning, transportFailure).pipe(
                  Effect.flip,
                ),
              ).toMatchObject({ stage });
            }),
          ),
        { discard: true },
      );
    }),
  );
  suite.effect('retains the real reader through STOP/STOPPED and removes its private directory', () =>
    Effect.gen(function* roundtrip() {
      const fs = yield* FileSystem.FileSystem;
      const removed = yield* Effect.scoped(
        Effect.gen(function* privateScope() {
          const channel = yield* openPriceGroupTemporalChannel(responseSchema);
          const directory = channel.socketPath.slice(0, channel.socketPath.lastIndexOf('/'));
          yield* guardPriceGroupTemporalSocketPath(channel.socketPath);
          for (const invalidPath of [
            `${directory}/other.sock`,
            `${directory}/../owner.sock`,
            `${directory}/nested/owner.sock`,
            '/pg1248-foreign/owner.sock',
          ]) {
            const failure = yield* guardPriceGroupTemporalSocketPath(invalidPath).pipe(Effect.flip);
            assert(Schema.is(TemporalFixtureUnavailable)(failure));
            expect(failure.stage).toBe('private-socket-path');
          }
          expect((yield* fs.stat(directory)).mode % 0o1000).toBe(0o700);
          const peer = yield* Effect.gen(function* readAndAcknowledge() {
            const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: channel.socketPath });
            const pull = yield* Socket.readerBytes(socket);
            const writer = yield* socket.writer;
            const line = yield* priceGroupTemporalLines(pull).pipe(Stream.runHead);
            const command = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('STOP') })),
            )(Option.getOrThrow(line));
            expect(command.type).toBe('STOP');
            const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(responseSchema))({ type: 'STOPPED' });
            yield* writer.write(`${encoded}\n`);
          }).pipe(Effect.forkChild);
          yield* channel.beginClose;
          yield* channel.send('{"type":"STOP"}');
          expect(yield* channel.next).toEqual({ type: 'STOPPED' });
          yield* Fiber.join(peer);
          return directory;
        }),
      );
      expect(yield* fs.exists(removed)).toBe(false);
    }),
  );
  suite.effect('fails typed when the actual peer closes after STOP without acknowledgement', () =>
    Effect.scoped(
      Effect.gen(function* earlyEof() {
        const channel = yield* openPriceGroupTemporalChannel(responseSchema);
        const peer = yield* Effect.scoped(
          Effect.gen(function* closeWithoutAcknowledgement() {
            const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: channel.socketPath });
            const pull = yield* Socket.readerBytes(socket);
            yield* priceGroupTemporalLines(pull).pipe(Stream.runHead);
          }),
        ).pipe(Effect.forkChild);
        yield* channel.beginClose;
        yield* channel.send('{"type":"STOP"}');
        const failure = yield* channel.next.pipe(Effect.flip);
        expect(Schema.is(TemporalFixtureUnavailable)(failure)).toBe(true);
        expect(failure.stage).toBe('private-channel-ended');
        yield* Fiber.join(peer);
      }),
    ),
  );
  suite.effect('preserves a declared owner failure and still completes the real STOP exchange', () =>
    Effect.scoped(
      Effect.gen(function* failureThenStop() {
        const channel = yield* openPriceGroupTemporalChannel(PriceGroupTemporalResponseSchema);
        const peer = yield* Effect.gen(function* declaredFailurePeer() {
          const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: channel.socketPath });
          const pull = yield* Socket.readerBytes(socket);
          const writer = yield* socket.writer;
          const encodedFailure = yield* Schema.encodeEffect(Schema.fromJsonString(PriceGroupTemporalResponseSchema))({
            code: 'action_permission_check_failed',
            stage: 'CREATE_UNAVAILABLE',
            type: 'FAILED',
            version: priceGroupTemporalProtocol,
          });
          yield* writer.write(`${encodedFailure}\n`);
          const line = yield* priceGroupTemporalLines(pull).pipe(Stream.runHead);
          const command = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('STOP') })),
          )(Option.getOrThrow(line));
          expect(command.type).toBe('STOP');
          const encodedStop = yield* Schema.encodeEffect(Schema.fromJsonString(PriceGroupTemporalResponseSchema))({
            type: 'STOPPED',
            version: priceGroupTemporalProtocol,
          });
          yield* writer.write(`${encodedStop}\n`);
        }).pipe(Effect.forkChild);
        expect(yield* channel.next).toEqual({
          code: 'action_permission_check_failed',
          stage: 'CREATE_UNAVAILABLE',
          type: 'FAILED',
          version: priceGroupTemporalProtocol,
        });
        yield* channel.beginClose;
        yield* channel.send('{"type":"STOP"}');
        expect(yield* channel.next).toEqual({ type: 'STOPPED', version: priceGroupTemporalProtocol });
        yield* Fiber.join(peer);
      }),
    ),
  );
  suite.effect('fails typed with private-response-decode when the peer sends an undecodable frame', () =>
    Effect.scoped(
      Effect.gen(function* undecodableFrame() {
        const channel = yield* openPriceGroupTemporalChannel(responseSchema);
        const peer = yield* Effect.scoped(
          Effect.gen(function* undecodablePeer() {
            const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: channel.socketPath });
            yield* Effect.asVoid(Socket.readerBytes(socket));
            const writer = yield* socket.writer;
            yield* writer.write('{"type":"UNKNOWN"}\n');
          }),
        ).pipe(Effect.forkChild);
        const failure = yield* channel.next.pipe(Effect.flip);
        assert(Schema.is(TemporalFixtureUnavailable)(failure));
        expect(failure.stage).toBe('private-response-decode');
        yield* Fiber.join(peer);
      }),
    ),
  );
  suite.effect('relays a declared catalog mutation failure with its owner code', () =>
    Effect.scoped(
      Effect.gen(function* mutationFailureThenStop() {
        const declared = {
          code: 'price_group_retirement_effective_time_conflict',
          stage: 'MUTATION_CONFLICT',
          type: 'FAILED',
          version: priceGroupTemporalProtocol,
        } as const;
        const channel = yield* openPriceGroupTemporalChannel(PriceGroupTemporalResponseSchema);
        const peer = yield* Effect.gen(function* mutationFailurePeer() {
          const socket = yield* NodeSocket.makeNet({ openTimeout: '2 seconds', path: channel.socketPath });
          const pull = yield* Socket.readerBytes(socket);
          const writer = yield* socket.writer;
          const encodedFailure = yield* Schema.encodeEffect(Schema.fromJsonString(PriceGroupTemporalResponseSchema))(
            declared,
          );
          yield* writer.write(`${encodedFailure}\n`);
          const line = yield* priceGroupTemporalLines(pull).pipe(Stream.runHead);
          const command = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('STOP') })),
          )(Option.getOrThrow(line));
          expect(command.type).toBe('STOP');
          const encodedStop = yield* Schema.encodeEffect(Schema.fromJsonString(PriceGroupTemporalResponseSchema))({
            type: 'STOPPED',
            version: priceGroupTemporalProtocol,
          });
          yield* writer.write(`${encodedStop}\n`);
        }).pipe(Effect.forkChild);
        expect(yield* channel.next).toEqual(declared);
        yield* channel.beginClose;
        yield* channel.send('{"type":"STOP"}');
        expect(yield* channel.next).toEqual({ type: 'STOPPED', version: priceGroupTemporalProtocol });
        yield* Fiber.join(peer);
      }),
    ),
  );
  for (const owner of ['commerce-customer-context', 'party-registry', 'price-group-catalog'] as const) {
    suite.effect(
      `resolves published ${owner} TEST entry and describes its real child without a database`,
      () =>
        Effect.gen(function* describePublishedOwner() {
          const bundle = yield* describePriceGroupTemporalOwner(owner);
          expect(bundle.marker.appId).toBe(owner);
          expect(bundle.marker.buildMarker.length).toBeGreaterThan(0);
          expect(bundle.contract.deployment.appId).toBe(owner);
          expect(bundle.contract.deployment.buildMarker).toBe(bundle.marker.buildMarker);
          const snapshot = yield* makePriceGroupTemporalComposition([bundle]);
          const [module] = snapshot.composition.modules;
          expect(module?.contractDocument).toBeDefined();
          expect(module?.requiredCoreCapabilities).toEqual(
            bundle.contract.manifest.requirements?.coreCapabilities ?? [],
          );
          for (const required of module?.requiredCoreCapabilities ?? []) {
            expect(snapshot.composition.shell.coreCapabilities).toContainEqual(required);
          }
          const crypto = yield* Digest.Digest;
          for (const artifact of [
            snapshot.composition.shell.runtimeContract,
            snapshot.composition.shell.federationManifest,
          ]) {
            const response = yield* HttpClient.get(artifact.url).pipe(Effect.provide(FetchHttpClient.layer));
            expect(response.status).toBe(200);
            const bytes = new Uint8Array(yield* response.arrayBuffer);
            expect(Buffer.from(yield* crypto.digest(Digest.sha256, bytes)).toString('hex')).toBe(artifact.sha256);
          }
          if (module?.federation.execution === 'browser') {
            const response = yield* HttpClient.get(module.federation.manifest.url).pipe(
              Effect.provide(FetchHttpClient.layer),
            );
            const body = yield* response.text;
            expect(response.status).toBe(200);
            const actualDigest = Buffer.from(
              yield* crypto.digest(Digest.sha256, new TextEncoder().encode(body)),
            ).toString('hex');
            expect(actualDigest).toBe(module.federation.manifest.sha256);
            const metadata = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(
                Schema.Struct({
                  exposes: Schema.Array(Schema.String),
                  name: Schema.String,
                  shared: Schema.Array(Schema.Never),
                }),
              ),
            )(body);
            expect(metadata.exposes).toEqual(
              bundle.contract.manifest.publicSurface.components.map(({ expose }) => expose),
            );
            expect(metadata.name).toBe(module.federation.remoteName);
          }
        }),
      30_000,
    );
  }
});
