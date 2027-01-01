import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { DetachedWindowAPI } from "happy-dom";
import { settleBrowser } from "./browser";
import { loopbackHttpLayer } from "./loopback-http";

declare global {
  interface Window {
    readonly happyDOM: DetachedWindowAPI;
  }
}

/** Real loopback HTTP. Browser requests use happy-dom's own fetch, never a replaced global. */
export const serveHttp = async (
  answer: (request: Request) => Response | Promise<Response>,
  prepare?: (outgoing: ReturnType<typeof NodeHttpServerRequest.toServerResponse>) => void,
) => {
  const requests: Request[] = [];
  const aborts: Promise<void>[] = [];
  const pending = new Set<Promise<void>>();
  const handler = Effect.gen(function* handleRequest() {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const outgoing = NodeHttpServerRequest.toServerResponse(incoming);
    prepare?.(outgoing);
    const finished: PromiseWithResolvers<void> = Promise.withResolvers();
    const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
    let answered = false;
    let answerStarted = false;
    let drained = false;
    const complete = () => {
      if (answered && drained) {
        pending.delete(finished.promise);
        finished.resolve();
      }
    };
    pending.add(finished.promise);
    aborts.push(aborted.promise);
    outgoing.once("finish", () => {
      drained = true;
      complete();
    });
    outgoing.once("close", () => {
      if (!outgoing.writableFinished) {
        aborted.resolve();
      }
      drained = true;
      complete();
    });
    return yield* Effect.gen(function* respond() {
      const body = yield* incoming.arrayBuffer;
      const init: RequestInit = { method: incoming.method };
      if (body.byteLength > 0) {
        init.body = body;
      }
      const request = new Request(Option.getOrThrow(HttpServerRequest.toURL(incoming)), init);
      // A browser Request constructor strips Cookie/Host. Headers.set is the public
      // API for retaining the actual server-side headers on both independent records.
      for (const [name, value] of Object.entries(incoming.headers)) {
        request.headers.set(name, value);
      }
      const recorded = request.clone();
      for (const [name, value] of request.headers) {
        recorded.headers.set(name, value);
      }
      requests.push(recorded);
      const response = yield* Effect.tryPromise({
        catch: String,
        try: async () => {
          answerStarted = true;
          try {
            return await answer(request);
          } finally {
            // Client interruption stops the fiber, not the underlying answer promise.
            answered = true;
            complete();
          }
        },
      });
      return HttpServerResponse.fromWeb(response);
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(HttpServerResponse.text(String(error), { status: 500 })),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (!answerStarted) {
            answered = true;
            complete();
          }
        }),
      ),
      Effect.interruptible,
    );
  });
  const runtime = ManagedRuntime.make(
    Layer.provideMerge(HttpServer.serve(handler), loopbackHttpLayer),
  );
  const origin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
  return {
    aborts,
    // The managed server drains real responses before its scope releases sockets.
    close: () => runtime.dispose(),
    /** Consume/abort native client requests and commit React before draining server handlers. */
    async idle() {
      if ("window" in globalThis) {
        await settleBrowser();
      }
      await runtime.runPromise(
        Effect.promise(() => Promise.all(pending)).pipe(
          Effect.repeat({ while: () => pending.size > 0 }),
        ),
      );
    },
    origin,
    requests,
  };
};

/** happy-dom's documented browser control API changes the document URL, not any global implementation. */
export const browserAt = (url: string) => {
  window.happyDOM.setURL(url);
};
