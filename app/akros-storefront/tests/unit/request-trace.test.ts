import { stdout } from "node:process";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { portalRoute, storefrontAction, storefrontRead } from "@/ontos/gateway";
import { inChannel } from "@/ontos/channel";
import { ingressTimer, observeIngress } from "@/ontos/request-trace";
import type { IngressEvent } from "@/ontos/request-trace";
import { clearSharedReads, createSharedReader } from "@/ontos/shared-read";
import { WARM_UP_AGENT, warmUpHeaders } from "@/ontos/shopper-requests";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient, TOKEN_PATH, tokenAnswer } from "../support/owner-relay";

const FIRST = "4bf92f3577b34da6a3ce929d0e0e4736";
const SECOND = "0af7651916cd43dd8448eb211c80319c";
const CALLER_SPAN = "00f067aa0ba902b7";
const PATH = "/currency-aware/merchandise/records";
const sentBy = (traceId: string, flags = "01") => `00-${traceId}-${CALLER_SPAN}-${flags}`;

let network: Awaited<ReturnType<typeof serveHttp>>;
let refusals: number;
let correlation: string | null;
let status: number;

beforeEach(async () => {
  refusals = 0;
  correlation = null;
  status = 200;
  network = await serveHttp((request) => {
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (refusals > 0) {
      refusals -= 1;
      return Response.json({ code: "STOREFRONT_AUTHENTICATION_FAILED" }, { status: 401 });
    }
    const headers = new Headers();
    if (correlation !== null) {
      headers.set("x-correlation-id", correlation);
    }
    return Response.json({ ok: true }, { headers, status });
  });
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(Date.now() + 60_000));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});

afterEach(async () => {
  clearSharedReads();
  await network.close();
  rstest.unstubAllEnvs();
});

const inRequest = async <A>(
  headers: Readonly<Record<string, string>>,
  work: () => Promise<A>,
): Promise<A> => {
  const context = nextRequest("http://shop.test/api/ontos/cart", { headers });
  try {
    return await context.run(work);
  } finally {
    await context.close();
  }
};
const ownerCalls = () => network.requests.filter(({ url }) => new URL(url).pathname !== TOKEN_PATH);
const traces = () => ownerCalls().map(({ headers }) => headers.get("traceparent"));
const continued = (traceId: string) =>
  expect.stringMatching(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, "u"));

const ask = async () => await storefrontRead(PATH, { question: "private" }, { once: true });
const visitQuestion = async () => await inRequest({ traceparent: sentBy(FIRST) }, ask);

describe("joining an independent Question root to its visit", () => {
  const id = "d13745ec-1e4d-45d3-87ec-4c54b69e610d";
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    correlation = id;
    rstest.spyOn(stdout, "write").mockImplementation((chunk) => {
      if (String(chunk).includes("storefront.question")) {
        lines.push(String(chunk));
      }
      return true;
    });
  });
  afterEach(() => {
    rstest.restoreAllMocks();
  });
  it.each([200, 503])("joins only the two identifiers and HTTP status %s", async (code) => {
    status = code;
    await (code === 200 ? visitQuestion() : expect(visitQuestion()).rejects.toThrow());
    expect(lines).toEqual([
      `${JSON.stringify({ correlationId: id, event: "storefront.question", status: code, traceId: FIRST })}\n`,
    ]);
  });
  it("skips changes, detached work, missing and malformed references", async () => {
    await inRequest({ traceparent: sentBy(FIRST) }, async () => {
      await storefrontAction("/currency-aware/orders", {}, "once");
      await storefrontRead(PATH, undefined, { once: true });
      await inChannel("B2C", ask);
    });
    correlation = null;
    await visitQuestion();
    correlation = "private";
    await visitQuestion();
    expect(lines).toEqual([]);
  });
  it.each(["", "not-a-date", "1", "9999999999999"])(
    "does not join outside a bounded operator window: %s",
    async (until) => {
      rstest.stubEnv("AKROS_TIMING_UNTIL_MS", until);
      await visitQuestion();
      const emit = rstest.fn<(event: IngressEvent) => void>();
      const timer = ingressTimer("quote", new AbortController().signal, emit);
      timer.enter("body");
      timer.answered(new Response());
      expect(emit).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    },
  );
});

describe("the trace of a storefront request", () => {
  it("continues on its read, change and portal route, each under a span of its own", async () => {
    await inRequest({ traceparent: sentBy(FIRST) }, async () => {
      await storefrontRead(PATH, {});
      await storefrontAction("/currency-aware/orders", {}, "once");
      await portalRoute({
        body: null,
        cookie: null,
        idempotencyKey: null,
        method: "GET",
        origin: "http://shop.test",
        path: "/me",
      });
    });
    expect(traces()).toEqual([continued(FIRST), continued(FIRST), continued(FIRST)]);
    expect(new Set([...traces(), sentBy(FIRST)]).size).toBe(4);
  });

  it.each(["00", "01", "ff"])("is sampled whatever flags %s the visitor sends", async (flags) => {
    await inRequest(
      { traceparent: sentBy(FIRST, flags) },
      async () => await storefrontRead(PATH, {}),
    );
    expect(traces()).toEqual([continued(FIRST)]);
  });

  it("takes along nothing else the visitor sent", async () => {
    await inRequest(
      {
        b3: `${SECOND}-${CALLER_SPAN}-1`,
        baggage: "email=private",
        traceparent: sentBy(FIRST),
        tracestate: "vendor=private",
        "x-trace-id": SECOND,
      },
      async () => await storefrontRead(PATH, {}),
    );
    const [call] = ownerCalls();
    expect(traces()).toEqual([continued(FIRST)]);
    for (const name of ["b3", "baggage", "tracestate", "x-trace-id"]) {
      expect(call?.headers.has(name), name).toBe(false);
    }
  });

  it.each([
    "private",
    `01-${FIRST}-${CALLER_SPAN}-01`,
    `00-${FIRST.toUpperCase()}-${CALLER_SPAN}-01`,
    `00-${"0".repeat(32)}-${CALLER_SPAN}-01`,
    `${sentBy(FIRST)}-private`,
    `${sentBy(FIRST)}, ${sentBy(SECOND)}`,
  ])("does not exist for the malformed header %s", async (traceparent) => {
    await inRequest({ traceparent }, async () => await storefrontRead(PATH, {}));
    expect(traces()).toEqual([null]);
  });

  it("does not exist without the header or outside a request", async () => {
    await inRequest({}, async () => await storefrontRead(PATH, {}));
    await storefrontRead(PATH, {});
    expect(traces()).toEqual([null, null]);
  });

  it("stays with its own request when two run at once, and off their shared token", async () => {
    // A refused token makes both ask for a new one.
    refusals = 1;
    await Promise.all(
      [FIRST, SECOND].map(
        async (traceId) =>
          await inRequest(
            { traceparent: sentBy(traceId) },
            async () => await storefrontRead(PATH, { traceId }),
          ),
      ),
    );
    const sent = await Promise.all(
      ownerCalls().map(async (call) => {
        const asked: unknown = await call.json();
        return [asked, call.headers.get("traceparent")];
      }),
    );
    expect(sent).toHaveLength(3);
    for (const [asked, traceparent] of sent) {
      expect([{ traceId: FIRST }, { traceId: SECOND }]).toContainEqual(asked);
      expect(asked).toEqual({ traceId: String(traceparent).split("-")[1] });
    }
    const tokens = network.requests.filter(({ url }) => new URL(url).pathname === TOKEN_PATH);
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every(({ headers }) => !headers.has("traceparent"))).toBe(true);
  });

  it("is not put on an answer shared with other requests, nor splits it", async () => {
    const shared = createSharedReader<unknown>();
    const visit = async (traceId: string) =>
      await inRequest(
        { traceparent: sentBy(traceId) },
        async () =>
          await shared(
            "one",
            60_000,
            async (operation) => await storefrontRead(PATH, {}, { operation }),
          ),
      );
    await Promise.all([visit(FIRST), visit(SECOND)]);
    await visit(SECOND);
    expect(traces()).toEqual([null]);
  });

  it("is not put on detached work a request starts", async () => {
    await inRequest(
      { traceparent: sentBy(FIRST) },
      async () => await inChannel("B2C", async () => await storefrontRead(PATH, {})),
    );
    expect(traces()).toEqual([null]);
  });
});

describe("the timing of an incoming request", () => {
  const ms = expect.any(Number);
  let answer: () => Promise<Response> | Response;
  let shop: Awaited<ReturnType<typeof serveHttp>>;
  let cache: string | null;
  let received: PromiseWithResolvers<IngressEvent>;
  let stop: () => void;
  const emit = rstest.fn<(event: IngressEvent) => void>();

  beforeEach(async () => {
    received = Promise.withResolvers();
    emit.mockReset().mockImplementation((event) => {
      received.resolve(event);
    });
    answer = () => new Response("private answer");
    cache = null;
    shop = await serveHttp(
      () => answer(),
      (response) => {
        // Next uses setHeader. A header sent only by writeHead is not available via getHeader on close.
        if (cache !== null) {
          response.setHeader("x-nextjs-cache", cache);
        }
      },
    );
    stop = observeIngress(emit);
  });

  afterEach(async () => {
    stop();
    await shop.close();
  });

  const visit = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${shop.origin}${path}`, init);
    await response.arrayBuffer();
    return response;
  };

  it("holds fixed names and numbers only, whatever the visitor and the page say", async () => {
    cache = "STALE";
    answer = () =>
      new Response("private answer", {
        headers: { "cache-control": "s-maxage=900" },
      });
    const response = await visit("/produkt/private-slug?email=private@shop.test", {
      headers: {
        baggage: "email=private",
        cookie: "session=private",
        rsc: "1",
        traceparent: sentBy(FIRST, "00"),
        tracestate: "vendor=private",
        // Its name alone makes nobody the warm-up.
        "user-agent": WARM_UP_AGENT,
        "x-ontos-warm-up": "private",
      },
    });
    await received.promise;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls).toEqual([
      [
        {
          bodyReadMs: null,
          cache: "STALE",
          closedMs: ms,
          event: "storefront.ingress.http",
          handedOffMs: ms,
          outcome: "finished",
          startedAt: ms,
          status: 200,
          surface: "rsc",
          traceId: FIRST,
          warmUp: false,
        },
      ],
    ]);
    expect(response.headers.get("x-nextjs-cache")).toBe("STALE");
    expect(response.headers.get("cache-control")).toBe("s-maxage=900");
    expect(response.headers.has("server-timing")).toBe(false);
  });

  it.each([
    ["/", {}, "html"],
    ["/produkt/din-933-a2.5", {}, "html"],
    ["/kosik", { "next-router-prefetch": "1", rsc: "1" }, "rsc-prefetch"],
    ["/api/ontos/cart?private", {}, "quote"],
    ["/api/ontos/product-variants/private", {}, "product-variants"],
    ["/api/ontos/checkout", {}, "checkout"],
    ["/api/ontos/private", {}, "api"],
  ] as const)("names the surface of %s", async (path, headers, surface) => {
    await visit(path, { headers });
    await received.promise;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ surface, traceId: null });
  });

  it("knows this server's own warm-up by its mark, and never writes the mark", async () => {
    rstest.stubEnv("PORT", new URL(shop.origin).port);
    const headers = warmUpHeaders();
    await visit("/", { headers });
    await received.promise;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ surface: "html", warmUp: true });
    const line = JSON.stringify(emit.mock.calls[0]);
    for (const value of Object.values(headers)) {
      expect(line).not.toContain(value);
    }
  });

  it("leaves out files, an unknown cache state and a malformed trace", async () => {
    cache = "private";
    await visit("/_next/static/private.js");
    await visit("/akros/logo.svg");
    await visit("/", { headers: { traceparent: "private" } });
    await received.promise;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      cache: "none",
      surface: "html",
      traceId: null,
    });
  });

  it("tells a visitor who left before the answer from a finished one", async () => {
    const held = Promise.withResolvers<Response>();
    answer = async () => await held.promise;
    const caller = new AbortController();
    const visited = fetch(`${shop.origin}/api/ontos/cart`, {
      body: "private",
      method: "POST",
      signal: caller.signal,
    });
    const left = expect(visited).rejects.toThrow();
    try {
      await rstest.waitFor(() => expect(shop.requests).toHaveLength(1));
      caller.abort();
      await left;
      await received.promise;
      expect(emit).toHaveBeenCalledTimes(1);
    } finally {
      held.resolve(new Response("late"));
    }
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      bodyReadMs: ms,
      handedOffMs: null,
      outcome: "aborted",
      status: null,
      surface: "quote",
    });
  });

  it("does not infer cache hits from a response whose cache header was not retained", async () => {
    answer = () => new Response(null, { headers: { "x-nextjs-cache": "HIT" } });
    const response = await visit("/");
    expect(response.headers.get("x-nextjs-cache")).toBe("HIT");
    await received.promise;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ cache: "none" });
  });

  it("ends with its observer", async () => {
    stop();
    await visit("/");
    await shop.idle();
    expect(emit).not.toHaveBeenCalled();
  });

  it("never changes a route's answer when it cannot be written", () => {
    const answered = Response.json({ ok: true });
    const timer = ingressTimer("quote", new AbortController().signal, () => {
      throw new Error("private");
    });
    expect(timer.answered(answered)).toBe(answered);
  });
});
