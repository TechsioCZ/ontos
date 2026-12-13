// @effect-diagnostics strictEffectProvide:off -- Native proof receiver fixture is the process entrypoint that composes its layers once; expires: 2027-03-31.
import { inspect } from 'node:util';
import { NodeHttpServer, NodeRuntime } from '@effect/platform-node';
import { Cause, Config, Effect, Exit, Predicate, Redacted, Schema, Tracer } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import apiRuntime from '../../api/index.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceOrderMarkerSchema } from '../../shared/api.ts';

class OrderFinalizationReceiverFailure extends Schema.TaggedError<OrderFinalizationReceiverFailure>()(
  'OrderFinalizationReceiverFailure',
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())), reason: Schema.String },
) {}

/**
 * Test-only observation of the runtime's own spans. Commerce Order installs its own Tracer inside its handlers, so the
 * span class it creates is observed: the first failure of each selected span writes its duration and complete Cause to
 * stderr, which the parent redacts and shows only when the proof fails. A 503 Problem carries no cause, so this is how a
 * failed proof tells which Order step and owner refused and after how long.
 */
const observeSelectedFailures = (selected: ReadonlySet<string>) => {
  const reported = new Set<string>();
  // The same ending NativeSpan performs (effect 4.1.4), followed by the observation.
  Tracer.NativeSpan.prototype.end = function end(this: Tracer.NativeSpan, endTime, exit) {
    if (Predicate.isTagged(this.status, 'Ended')) {
      return;
    }
    this.status = { _tag: 'Ended', endTime, exit, startTime: this.status.startTime };
    if (Exit.isSuccess(exit) || !selected.has(this.name) || reported.has(this.name)) {
      return;
    }
    reported.add(this.name);
    const elapsedMilliseconds = (endTime - this.startTime) / 1_000_000n;
    const diagnostic = `${this.name} failed after ${elapsedMilliseconds} ms\n${Cause.pretty(exit.cause)}\n${inspect(exit.cause, { colors: false, customInspect: false, depth: 8, maxStringLength: null })}`;
    process.stderr.write(`${diagnostic}\n`);
  };
};

const describe = Schema.encodeEffect(Schema.fromJsonString(commerceOrderMarkerSchema))(ultramodernApiMarker).pipe(
  Effect.flatMap((line) => Effect.sync(() => process.stdout.write(`${line}\n`))),
);
const serve = Effect.scoped(
  Effect.gen(function* serveActualOrderFinalizationReceiver() {
    const selected = yield* Config.String('ONTOS_ORDER_CHAIN_FAILURE_SPANS').pipe(Config.withDefault(''));
    const spans = new Set(selected.split(',').filter((name) => name.length > 0));
    if (spans.size > 0) {
      observeSelectedFailures(spans);
    }
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => apiRuntime.createHandler()),
      (handler) => Effect.promise(handler.dispose.bind(handler)),
    );
    const server = yield* HttpServer.HttpServer;
    yield* server.serve(
      Effect.gen(function* forwardUnchangedDefaultRequest() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const webRequest = yield* HttpServerRequest.toWeb(request);
        const response = yield* Effect.tryPromise({
          catch: (cause) =>
            new OrderFinalizationReceiverFailure({
              cause: Redacted.make(cause),
              reason: 'The default Commerce Order HTTP adapter failed',
            }),
          try: runtime.handler.bind(runtime, webRequest, undefined),
        });
        return HttpServerResponse.fromWeb(response);
      }),
    );
    const { address } = server;
    if (!Schema.is(Schema.Struct({ port: Schema.Int.check(Schema.isGreaterThan(0)) }))(address)) {
      return yield* new OrderFinalizationReceiverFailure({ reason: 'A loopback receiver address is required' });
    }
    const line = yield* Schema.encodeEffect(
      Schema.fromJsonString(
        Schema.Struct({
          marker: commerceOrderMarkerSchema,
          port: Schema.Int.check(Schema.isGreaterThan(0)),
          type: Schema.Literal('ready'),
        }),
      ),
    )({ marker: ultramodernApiMarker, port: address.port, type: 'ready' });
    yield* Effect.sync(() => process.stdout.write(`${line}\n`));
    return yield* Effect.never;
  }),
);

const main = process.argv.includes('--describe') ? describe : serve;
NodeRuntime.runMain(main.pipe(Effect.provide(NodeHttpServer.layerTest)));
