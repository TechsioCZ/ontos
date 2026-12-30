import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { describe, expect, it } from "effect-rstest";
import { rstest } from "@rstest/core";
import { getCatalog } from "../src/ontos/catalog";
import {
  ownerHead,
  ownerReadRoutes,
  storefrontClientEnvironment,
  STOREFRONT_API_PATH,
} from "./support/owner-relay";
import { ownerServer } from "./support/owner-server";

const tenantId = "70000000-0000-4000-8000-000000000099";
const legalEntityId = "71000000-0000-4000-8000-000000000099";
const marketId = "72000000-0000-4000-8000-000000000099";
const marketCatalog = {
  associations: [
    {
      channel: "B2C",
      effectivePeriod: { startsAt: "2020-01-01T00:00:00Z" },
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      storefrontRef: { appId: "n1-storefront", tenantId },
    },
  ],
  markets: [
    {
      effectivePeriod: { startsAt: "2020-01-01T00:00:00Z" },
      lifecycle: "ACTIVE",
      marketCode: "N1",
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      supportedLocales: ["cs-CZ"],
    },
  ],
};
const isRevisionRead = Schema.is(
  Schema.Struct({
    view: Schema.Struct({ storefrontCatalog: Schema.Struct({ mode: Schema.String }) }),
  }),
);

/** A Shell whose catalogue is saved with `save`, and whose change stream `open`s and `drop`s. */
const fakeShell = () => {
  const encoder = new TextEncoder();
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const counts = { catalogueReads: 0, inFlight: 0, revisionReads: 0, streamsOpened: 0 };
  let accepting = false;
  let revision = 1;
  const send = (frame: string) => {
    for (const stream of streams) {
      stream.enqueue(encoder.encode(frame));
    }
  };
  const application = Layer.mergeAll(
    ownerReadRoutes(({ query, readName }) =>
      Effect.sync(() => {
        if (isRevisionRead(query)) {
          counts.revisionReads += 1;
        } else {
          counts.catalogueReads += 1;
        }
        return HttpServerResponse.jsonUnsafe(
          readName === "current-market-catalog"
            ? marketCatalog
            : {
                market: { configured: true, currency: "CZK", marketId },
                products: [{ id: "product", name: `Saved ${revision}`, slug: "product" }],
                revision,
              },
          { headers: ownerHead() },
        );
      }),
    ),
    HttpRouter.add(
      "GET",
      `${STOREFRONT_API_PATH}/live-changes`,
      Effect.sync(() => {
        if (!accepting) {
          return HttpServerResponse.empty({ status: 503 });
        }
        counts.streamsOpened += 1;
        let opened: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            streams.delete(opened);
          },
          start(controller) {
            opened = controller;
            streams.add(controller);
            controller.enqueue(encoder.encode("retry: 3000\nid: e.1\n: connected\n\n"));
          },
        });
        return HttpServerResponse.fromWeb(
          new Response(body, { headers: { "content-type": "text/event-stream" } }),
        );
      }),
    ),
  );
  return {
    /** The hub reports a commit about 300 ms after it. */
    announce: () => send("id: e.2\nevent: change\ndata: merchandise\n\n"),
    counts,
    drop: () => {
      accepting = false;
      for (const stream of streams) {
        stream.close();
      }
      streams.clear();
    },
    layer: ownerServer(application, {
      ...storefrontClientEnvironment,
      NEXT_RUNTIME: "nodejs",
      ONTOS_STOREFRONT_LEGAL_ENTITY_ID: legalEntityId,
      ONTOS_STOREFRONT_TENANT_ID: tenantId,
    }),
    open: () => {
      accepting = true;
    },
    ping: () => send(": ping\n\n"),
    save: () => {
      revision += 1;
      return `Saved ${revision}`;
    },
  };
};

const STEP_MS = 500;
const eventLoopTurn = Effect.callback<null>((resume) => {
  setImmediate(() => resume(Effect.succeed(null)));
});
/** Real loopback answers arrive between two steps of the virtual clock. */
const settle = eventLoopTurn.pipe(Effect.repeat({ times: 40 }));
const pass = (ms: number) =>
  Effect.promise(() => rstest.advanceTimersByTimeAsync(STEP_MS)).pipe(
    Effect.andThen(settle),
    Effect.repeat({ times: ms / STEP_MS - 1 }),
  );
/** The product name a visitor of the landing page sees. */
const visit = Effect.promise(() => getCatalog("cs", JSON.stringify({ featured: true }))).pipe(
  Effect.map((result) =>
    result.state === "ready" ? result.catalog.products[0]?.name : result.reason,
  ),
);
const virtualTime = Effect.acquireRelease(
  Effect.sync(() =>
    rstest.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    }),
  ),
  () => Effect.sync(() => rstest.useRealTimers()),
);

describe("catalogue freshness", () => {
  it.live(
    "polls the owner only while shoppers come and the change stream is down, and shows a save 1.5 s later either way",
    () => {
      const shell = fakeShell();
      const { counts } = shell;
      const revisionReadsIn = (ms: number) =>
        Effect.gen(function* countRevisionReads() {
          const before = counts.revisionReads;
          yield* pass(ms);
          return counts.revisionReads - before;
        });
      return Effect.gen(function* streamLifetime() {
        yield* Layer.build(shell.layer);
        yield* virtualTime;
        yield* Effect.addFinalizer(() => Effect.sync(shell.drop));
        // No stream: the owner is polled, and a save shows on a visit 1.5 s after it.
        expect(yield* visit).toBe("Saved 1");
        expect(yield* revisionReadsIn(5000)).toBeGreaterThan(5);
        const polled = shell.save();
        yield* pass(1500);
        expect(yield* visit).toBe(polled);

        // The stream opens (retried at most every 30 s): at most one read after a visit, and none once the shop is quiet.
        shell.open();
        yield* pass(31_000);
        expect(yield* visit).toBe(polled);
        // The hub pings every 25 s; a stream silent for a minute counts as lost.
        shell.ping();
        expect(yield* revisionReadsIn(16_000)).toBeLessThanOrEqual(1);
        expect(yield* revisionReadsIn(35_000)).toBe(0);
        expect(counts.streamsOpened).toBe(1);

        // A save the stream announces is read at once, not at the next 30 s read.
        const streamed = shell.save();
        yield* pass(500);
        shell.announce();
        yield* settle;
        yield* pass(1000);
        expect(yield* visit).toBe(streamed);

        // The stream drops: polling again, with the same promise.
        shell.drop();
        yield* settle;
        expect(yield* revisionReadsIn(5000)).toBeGreaterThan(5);
        const dropped = shell.save();
        yield* pass(1500);
        expect(yield* visit).toBe(dropped);

        // It recovers: one new stream, and the owner is quiet again.
        shell.open();
        yield* pass(31_000);
        expect(counts.streamsOpened).toBe(2);
        expect(yield* revisionReadsIn(25_000)).toBeLessThanOrEqual(2);
      }).pipe(Effect.scoped);
    },
    60_000,
  );
});
