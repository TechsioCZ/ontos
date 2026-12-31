import { createServer } from 'node:http';

import type { DefinePricePayloadSchema, DefinePriceResultSchema } from '@app/pricing/actions/define-price';
import { DefinePricesBulkPayloadSchema, DefinePricesBulkResultSchema } from '@app/pricing/actions/define-prices-bulk';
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
interface ArmedPriceLoss {
  readonly at: InternalC14PriceLoss;
  readonly lost: Deferred.Deferred<PriceSend>;
  readonly released: Deferred.Deferred<boolean>;
}
/**
 * Loses one Price request, sent alone or in a bulk call, once armed. The lost request is held, so the worker that sent
 * it learns nothing until the test stopped that worker and releases the request. The server runs a request
 * uninterruptibly: one that is held must be released, or neither its client's death nor the end of the fixture ends it.
 */
const makePriceLoss = Effect.gen(function* makePriceLoss() {
  const armed = yield* Ref.make(Option.none<ArmedPriceLoss>());
  const closed = yield* Deferred.make<boolean>();
  const sends = yield* Ref.make<readonly PriceSend[]>([]);
  /**
   * Records a request with the status Pricing answered it, if it did, and says whether it is lost here. A lost one is
   * held until its release and must then end without being forwarded or answered with what Pricing said.
   */
  const record = Effect.fn('InternalC14PricingRoutes.recordPriceSend')(function* recordSend(
    pathname: string,
    status: Option.Option<number>,
  ) {
    const bulk = pathname.endsWith(definePricesPath);
    if (!bulk && !pathname.endsWith(definePricePath)) {
      return false;
    }
    const loss = Option.getOrUndefined(yield* Ref.get(armed));
    const held = loss?.at === (Option.isNone(status) ? 'request' : 'reply') ? loss : undefined;
    if (Option.isNone(status) && held === undefined) {
      return false;
    }
    yield* Ref.update(sends, (earlier) => [...earlier, { bulk, status }]);
    if (held === undefined) {
      return false;
    }
    yield* Ref.set(armed, Option.none());
    yield* Deferred.succeed(held.lost, { bulk, status });
    yield* Effect.raceFirst(Deferred.await(held.released), Deferred.await(closed));
    return true;
  });
  return {
    /** Arms the loss: `lost` waits until it happened, `release` ends the held request once its worker is gone. */
    arm: Effect.fn('InternalC14PricingRoutes.armPriceLoss')(function* armLoss(at: InternalC14PriceLoss) {
      const lost = yield* Deferred.make<PriceSend>();
      const released = yield* Deferred.make<boolean>();
      yield* Ref.set(armed, Option.some({ at, lost, released }));
      return { lost: Deferred.await(lost), release: Deferred.succeed(released, true) };
    }),
    /** Ends every held request, and any that would still be held. */
    close: Deferred.succeed(closed, true),
    record,
    /** Every Price request a worker sent since the last read. */
    takeSends: Ref.getAndSet(sends, []),
  };
});

type SentPrice = (typeof DefinePricesBulkPayloadSchema.Type)['items'][number];
/** The armed Price among the Prices of one call. */
const priceOf = (items: readonly SentPrice[], armed: Option.Option<string>) =>
  Option.fromUndefinedOr(items.find(({ payload }) => Option.contains(armed, payload.priceRef.resourceId)));
const PriceAnswersSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  items: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        outcome: Schema.String,
        result: Schema.optionalKey(
          Schema.Struct({
            dependency: Schema.optionalKey(PriceSourceAssertionDependencySchema),
            outcome: Schema.String,
          }),
        ),
      }),
    ),
  ),
});
/** The payload-free codes of a reply. */
const describeAnswers = (status: number, { code, items = [] }: typeof PriceAnswersSchema.Type) => {
  const answers = items.map(({ outcome, result }) =>
    [outcome, result?.outcome ?? 'unavailable', result?.dependency ?? 'unavailable'].join(' '),
  );
  return `HTTP ${status}; code: ${code ?? 'unavailable'}; Prices: ${answers.join(', ')}`;
};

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
      let lostItemKey = Option.none<string>();
      let holdForRevocation = false;
      if (path.pathname.endsWith('/reads/price-source-result-lookup')) {
        yield* Ref.update(sourceReceiptReads, (count) => count + 1);
      }
      if (path.pathname.endsWith(definePricesPath)) {
        const { items } = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () =>
            await Schema.decodeUnknownPromise(DefinePricesBulkPayloadSchema)(await request.clone().json()),
        });
        const armedPrice = priceOf(items, yield* Ref.get(armedPriceId));
        const revokedPrice = priceOf(items, yield* Ref.get(revocationPriceId));
        if (Option.isSome(armedPrice)) {
          yield* Ref.update(armedPriceCommandCount, (count) => count + 1);
          if (!(yield* Ref.getAndSet(intercepted, true))) {
            lostItemKey = Option.some(armedPrice.value.itemKey);
            yield* Deferred.succeed(arrived, armedPrice.value.payload);
            if (!(yield* Deferred.await(released))) {
              return HttpServerResponse.empty({ status: 503 });
            }
          }
        }
        if (Option.isSome(revokedPrice)) {
          holdForRevocation = yield* Deferred.succeed(revocationArrived, revokedPrice.value.payload);
          if (holdForRevocation && !(yield* Deferred.await(revocationReleased))) {
            return HttpServerResponse.empty({ status: 503 });
          }
        }
      }
      if (yield* priceLoss.record(path.pathname, Option.none())) {
        return HttpServerResponse.empty({ status: 503 });
      }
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
          path.pathname.endsWith(definePricesPath)
            ? Effect.tryPromise({
                catch: unavailable,
                try: async () => await Schema.decodeUnknownPromise(PriceAnswersSchema)(await reply.clone().json()),
              }).pipe(
                Effect.flatMap((metadata) => Ref.set(diagnostic, describeAnswers(reply.status, metadata))),
                Effect.catch(() => Ref.set(diagnostic, `The native Price reply HTTP ${reply.status} was not JSON`)),
              )
            : Effect.void,
        ),
      );
      if (yield* priceLoss.record(path.pathname, Option.some(response.status))) {
        // Nobody reads this answer; an unread one would keep Pricing's connection open while Pricing closes.
        yield* Effect.ignore(Effect.tryPromise(async () => await response.body?.cancel()));
        return HttpServerResponse.empty({ status: 503 });
      }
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
      if (Option.isSome(lostItemKey) && response.status === 200) {
        const { items } = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () =>
            await Schema.decodeUnknownPromise(DefinePricesBulkResultSchema)(await response.clone().json()),
        });
        const { value: armedKey } = lostItemKey;
        const answer = items.find(({ itemKey }) => itemKey === armedKey);
        if (answer?.outcome === 'COMPLETED' && answer.result.outcome === 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
          yield* Deferred.succeed(committedReplyLost, answer.result);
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
        yield* priceLoss.close;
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
