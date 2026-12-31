import { createServer } from 'node:http';

import { DefinePricePayloadSchema, DefinePriceResultSchema } from '@app/pricing/actions/define-price';
import { PriceSourceAssertionDependencySchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { NodeHttpServer } from '@effect/platform-node';
import { Context, Deferred, Effect, Layer, Option, Ref, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { SymmyC14ProductFixtureUnavailable } from './symmy-c14-product-runtime.mts';

const unavailable = () =>
  new SymmyC14ProductFixtureUnavailable({ message: 'The owned first-Price transport barrier is unavailable' });

const definePricePath = '/actions/define-price';
const definePricesPath = '/actions/define-prices-bulk';
/** Where the next Price request is lost: before Pricing sees it, or after Pricing answered it. */
const InternalC14PriceLossSchema = Schema.Literals(['reply', 'request']);
export type InternalC14PriceLoss = typeof InternalC14PriceLossSchema.Type;
interface PriceSend {
  readonly bulk: boolean;
  /** The status Pricing answered, or none for a request it never saw. */
  readonly status: Option.Option<number>;
}
/**
 * Loses one Price request, sent alone or in a bulk call, once armed. The lost request never ends, so the worker that
 * sent it learns nothing until the test stops it.
 */
const makePriceLoss = Effect.gen(function* makePriceLoss() {
  const armed = yield* Ref.make(
    Option.none<{ readonly at: InternalC14PriceLoss; readonly lost: Deferred.Deferred<PriceSend> }>(),
  );
  const sends = yield* Ref.make<readonly PriceSend[]>([]);
  /** Records a request with the status Pricing answered it, if it did. One that is lost here never ends. */
  const record = Effect.fn('InternalC14PricingRoutes.recordPriceSend')(function* recordSend(
    pathname: string,
    status: Option.Option<number>,
  ) {
    const bulk = pathname.endsWith(definePricesPath);
    if (!bulk && !pathname.endsWith(definePricePath)) {
      return yield* Effect.void;
    }
    const loss = Option.getOrUndefined(yield* Ref.get(armed));
    const lost = loss?.at === (Option.isNone(status) ? 'request' : 'reply') ? loss.lost : undefined;
    if (Option.isNone(status) && lost === undefined) {
      return yield* Effect.void;
    }
    yield* Ref.update(sends, (earlier) => [...earlier, { bulk, status }]);
    if (lost === undefined) {
      return yield* Effect.void;
    }
    yield* Ref.set(armed, Option.none());
    yield* Deferred.succeed(lost, { bulk, status });
    return yield* Effect.never;
  });
  return {
    /** Arms the loss and gives what waits until it happened. */
    arm: Effect.fn('InternalC14PricingRoutes.armPriceLoss')(function* armLoss(at: InternalC14PriceLoss) {
      const lost = yield* Deferred.make<PriceSend>();
      yield* Ref.set(armed, Option.some({ at, lost }));
      return Deferred.await(lost);
    }),
    record,
    /** Every Price request a worker sent since the last read. */
    takeSends: Ref.getAndSet(sends, []),
  };
});

// Admission pins the identity before dispatch. Never intercept an unrelated Price by arrival order.
const arm = (price: Ref.Ref<Option.Option<string>>) => (priceId: string) =>
  Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(priceId).pipe(
    Effect.flatMap((id) => Ref.set(price, Option.some(id))),
  );

/** Test transport only: separately hold one Price for ACK loss and another for route deactivation. */
export const installInternalC14PriceDispatchBarrier = Effect.fn('InternalC14PricingRoutes.barrier')(
  function* installBarrier(input: { readonly port: number; readonly targetOrigin: string }) {
    const target = yield* Schema.decodeUnknownEffect(
      Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d+$/u)),
    )(input.targetOrigin);
    const httpServer = createServer();
    const server = Context.get(
      yield* Layer.build(NodeHttpServer.layer(() => httpServer, { host: '127.0.0.1', port: input.port })),
      HttpServer.HttpServer,
    );
    const arrived = yield* Deferred.make<typeof DefinePricePayloadSchema.Type>();
    const committedReplyLost =
      yield* Deferred.make<
        Extract<typeof DefinePriceResultSchema.Type, { readonly outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' }>
      >();
    const released = yield* Deferred.make<boolean>();
    const lostAckReleased = yield* Deferred.make<boolean>();
    const revocationArrived = yield* Deferred.make<typeof DefinePricePayloadSchema.Type>();
    const revocationReleased = yield* Deferred.make<boolean>();
    const revocationReply = yield* Deferred.make<{ readonly code?: string; readonly status: number }>();
    const revocationPriceId = yield* Ref.make(Option.none<string>());
    const intercepted = yield* Ref.make(false);
    const armedPriceCommandCount = yield* Ref.make(0);
    const sourceReceiptReads = yield* Ref.make(0);
    const diagnostic = yield* Ref.make('none');
    const armedPriceId = yield* Ref.make(Option.none<string>());
    const priceLoss = yield* makePriceLoss;
    const application = Effect.gen(function* forwardActualPricingRequest() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      const path = new URL(request.url);
      let loseAcceptedReply = false;
      let holdForRevocation = false;
      if (path.pathname.endsWith('/reads/price-source-result-lookup')) {
        yield* Ref.update(sourceReceiptReads, (count) => count + 1);
      }
      if (path.pathname.endsWith(definePricePath)) {
        const payload = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () => await Schema.decodeUnknownPromise(DefinePricePayloadSchema)(await request.clone().json()),
        });
        const armedNow = yield* Ref.get(armedPriceId);
        const revokeNow = yield* Ref.get(revocationPriceId);
        if (Option.isSome(armedNow) && payload.priceRef.resourceId === armedNow.value) {
          yield* Ref.update(armedPriceCommandCount, (count) => count + 1);
          if (!(yield* Ref.getAndSet(intercepted, true))) {
            loseAcceptedReply = true;
            yield* Deferred.succeed(arrived, payload);
            if (!(yield* Deferred.await(released))) {
              return HttpServerResponse.empty({ status: 503 });
            }
          }
        }
        if (Option.isSome(revokeNow) && payload.priceRef.resourceId === revokeNow.value) {
          holdForRevocation = yield* Deferred.succeed(revocationArrived, payload);
          if (holdForRevocation && !(yield* Deferred.await(revocationReleased))) {
            return HttpServerResponse.empty({ status: 503 });
          }
        }
      }
      yield* priceLoss.record(path.pathname, Option.none());
      const response = yield* Effect.tryPromise({
        catch: (cause) => {
          const parsed = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String, name: Schema.String }))(
            cause,
          );
          return new SymmyC14ProductFixtureUnavailable({
            message:
              Option.isSome(parsed) && parsed.value.message.includes('duplex')
                ? 'The native first-Price transport requires Request duplex'
                : 'The native first-Price transport request failed',
          });
        },
        try: async () => {
          const forwarded = new Request(`${target}${path.pathname}${path.search}`, request);
          // Hop-by-hop transport headers are recreated by Fetch; end-to-end headers and body stay unchanged.
          for (const name of [
            'connection',
            'keep-alive',
            'proxy-authenticate',
            'proxy-authorization',
            'te',
            'trailer',
            'transfer-encoding',
            'upgrade',
          ]) {
            forwarded.headers.delete(name);
          }
          return await fetch(forwarded);
        },
      }).pipe(
        Effect.tapError((error) => Ref.set(diagnostic, error.message)),
        Effect.tap((reply) =>
          path.pathname.endsWith(definePricePath)
            ? Effect.tryPromise({
                catch: unavailable,
                try: async () =>
                  await Schema.decodeUnknownPromise(
                    Schema.Struct({
                      code: Schema.optionalKey(Schema.String),
                      dependency: Schema.optionalKey(PriceSourceAssertionDependencySchema),
                      outcome: Schema.optionalKey(Schema.String),
                    }),
                  )(await reply.clone().json()),
              }).pipe(
                Effect.flatMap((metadata) =>
                  Ref.set(
                    diagnostic,
                    `HTTP ${reply.status}; outcome: ${metadata.outcome ?? 'unavailable'}; dependency: ${metadata.dependency ?? 'unavailable'}; code: ${metadata.code ?? 'unavailable'}`,
                  ),
                ),
                Effect.catch(() => Ref.set(diagnostic, `The native Price reply HTTP ${reply.status} was not JSON`)),
              )
            : Effect.void,
        ),
      );
      yield* priceLoss.record(path.pathname, Option.some(response.status));
      if (holdForRevocation) {
        const problem = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () =>
            await Schema.decodeUnknownPromise(Schema.Struct({ code: Schema.optionalKey(Schema.String) }))(
              await response.clone().json(),
            ),
        }).pipe(Effect.catch(() => Effect.succeed({})));
        yield* Deferred.succeed(revocationReply, { ...problem, status: response.status });
      }
      if (loseAcceptedReply && response.status === 200) {
        const assessment = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () => await Schema.decodeUnknownPromise(DefinePriceResultSchema)(await response.clone().json()),
        });
        if (assessment.outcome === 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
          yield* Deferred.succeed(committedReplyLost, assessment);
          // Do not expose a retryable response until the test has stopped the original worker.
          // Otherwise that process can recover the receipt before the restart being proved.
          yield* Deferred.await(lostAckReleased);
          return HttpServerResponse.empty({ status: 503 });
        }
      }
      return HttpServerResponse.fromWeb(response);
    });
    yield* server.serve(application);
    // This runs before the server shutdown waits for open requests. Abandon any held
    // request on fixture exit without forwarding it after a failed assertion.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* closeBarrier() {
        yield* Deferred.succeed(released, false);
        yield* Deferred.succeed(lostAckReleased, false);
        yield* Deferred.succeed(revocationReleased, false);
        httpServer.closeAllConnections();
      }),
    );
    return {
      armedPriceCommandCount: Ref.get(armedPriceCommandCount),
      armForPrice: arm(armedPriceId),
      arrived: Deferred.await(arrived),
      committedReplyLost: Deferred.await(committedReplyLost),
      diagnostic: Ref.get(diagnostic),
      priceLoss: { arm: priceLoss.arm, takeSends: priceLoss.takeSends },
      release: Deferred.succeed(released, true),
      releaseLostAck: Deferred.succeed(lostAckReleased, true),
      revocation: {
        armForPrice: arm(revocationPriceId),
        arrived: Deferred.await(revocationArrived),
        release: Deferred.succeed(revocationReleased, true),
        reply: Deferred.await(revocationReply),
      },
      sourceReceiptReads: Ref.get(sourceReceiptReads),
    };
  },
);
