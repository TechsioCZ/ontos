import { createServer } from 'node:http';

import { coreOperations } from '@app/core-runtime/sdk/core';
import type { OperationOutput } from '@app/core-runtime/sdk';
import { NodeHttpServer } from '@effect/platform-node';
import { Context, Effect, Layer, Match, Option, Ref, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

/*
 * CONTROLLED FAULT INJECTION. The network between a compiled module and the Shell gateway it asks. Every request is
 * forwarded to the real Shell unchanged; only while a fault is programmed is the answer of Core's Current operation
 * withheld, changed or delayed. A changed answer starts from the one Core really gave and still has to satisfy Core's
 * own response schema, so the module's client accepts it and the module's own rules have to judge it.
 */

type CurrentAnswer = OperationOutput<typeof coreOperations.assetCurrent>;

export type CurrentFault =
  /** Deliver another list of entries than the one Core answered. */
  | {
      readonly change: (entries: CurrentAnswer['entries']) => CurrentAnswer['entries'];
      readonly kind: 'change_answer';
    }
  /** Hold Core's unchanged answer back until this has run: something happens while the module waits. */
  | { readonly kind: 'before_delivery'; readonly run: Effect.Effect<void> }
  /** Answer 503 without asking the Shell. */
  | { readonly kind: 'outage' };

class GatewayRelayUnavailable extends Schema.TaggedError<GatewayRelayUnavailable>()('GatewayRelayUnavailable', {
  message: Schema.String,
}) {}

const HOP_HEADERS = ['connection', 'host', 'keep-alive', 'transfer-encoding', 'upgrade'];
/** Where the Shell hosts `coreOperations.assetCurrent`. */
const CURRENT_PATH = '/core/operations/asset-current';
const CurrentAnswerJson = Schema.fromJsonString(coreOperations.assetCurrent.response);

const deliver = (answer: CurrentAnswer) =>
  Schema.encodeEffect(CurrentAnswerJson)(answer).pipe(
    Effect.map((body) => HttpServerResponse.text(body, { contentType: 'application/json' })),
  );

/** Starts the relay on `port` in front of the Shell for the surrounding scope. */
export const startCoreMediaGatewayRelay = Effect.fn('CoreMediaGatewayRelay.start')(function* startRelay(input: {
  readonly port: number;
  readonly shellOrigin: string;
}) {
  const programmed = yield* Ref.make(Option.none<CurrentFault>());
  /**
   * The faults that really hit a Current request, in order. One that needs Core's answer counts only once the answer to
   * deliver was built from it, so a read that never asked Core, a Core refusal or a relay failure leaves none.
   */
  const injected = yield* Ref.make<readonly CurrentFault['kind'][]>([]);
  const statuses = yield* Ref.make<readonly number[]>([]);
  const originals = yield* Ref.make<readonly CurrentAnswer['entries'][]>([]);
  const server = Context.get(
    yield* Layer.build(NodeHttpServer.layer(createServer, { host: '127.0.0.1', port: input.port })),
    HttpServer.HttpServer,
  );

  const forward = Effect.fn('CoreMediaGatewayRelay.forward')(function* forward(request: Request) {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) {
      headers.delete(name);
    }
    const init = { body: request.body, duplex: 'half' as const, headers, method: request.method };
    const response = yield* Effect.tryPromise({
      catch: () => new GatewayRelayUnavailable({ message: 'The Shell did not answer the relay' }),
      try: async () => await fetch(new Request(`${input.shellOrigin}${pathname}${search}`, init)),
    });
    if (pathname.endsWith(CURRENT_PATH)) {
      yield* Ref.update(statuses, (previous) => [...previous, response.status]);
    }
    return response;
  });

  /** Core's own answer to this request; it fails on a refusal or an unreadable body, before the fault is counted. */
  const answerOf = Effect.fn('CoreMediaGatewayRelay.answerOf')(function* answerOf(request: Request) {
    const response = yield* forward(request);
    const text = yield* Effect.tryPromise({
      catch: () => new GatewayRelayUnavailable({ message: 'The Shell answer could not be read' }),
      try: async () => await response.text(),
    });
    const answer = yield* Schema.decodeUnknownEffect(CurrentAnswerJson)(text);
    yield* Ref.update(originals, (previous) => [...previous, answer.entries]);
    return answer;
  });

  yield* server.serve(
    Effect.gen(function* relayRequest() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      const asked = new URL(request.url).pathname.endsWith(CURRENT_PATH);
      const fault = asked ? yield* Ref.get(programmed) : Option.none<CurrentFault>();
      if (Option.isNone(fault)) {
        return HttpServerResponse.fromWeb(yield* forward(request));
      }
      const answer = yield* Match.value(fault.value).pipe(
        Match.discriminatorsExhaustive('kind')({
          before_delivery: ({ run }) => answerOf(request).pipe(Effect.tap(run), Effect.flatMap(deliver)),
          change_answer: ({ change }) =>
            answerOf(request).pipe(Effect.flatMap(({ entries }) => deliver({ entries: change(entries) }))),
          outage: () => Effect.succeed(HttpServerResponse.empty({ status: 503 })),
        }),
      );
      yield* Ref.update(injected, (previous) => [...previous, fault.value.kind]);
      return answer;
    }),
  );

  /** One Catalog read, with an optional fault. Keep Core's response separate from the answer Catalog received. */
  const during = <A, FailureError, Services>(
    fault: CurrentFault | undefined,
    use: Effect.Effect<A, FailureError, Services>,
  ) =>
    Effect.gen(function* readWindow() {
      yield* Ref.set(statuses, []);
      yield* Ref.set(originals, []);
      yield* Ref.set(injected, []);
      const value = yield* Effect.acquireUseRelease(
        Ref.set(programmed, Option.fromUndefinedOr(fault)),
        () => use,
        () => Ref.set(programmed, Option.none()),
      );
      return {
        injected: yield* Ref.get(injected),
        originals: yield* Ref.get(originals),
        statuses: yield* Ref.get(statuses),
        value,
      };
    });
  return { during, origin: `http://127.0.0.1:${input.port}` };
});
