import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { portalRoute, storefrontAction, storefrontRead } from "@/ontos/gateway";
import { inChannel } from "@/ontos/channel";
import { clearSharedReads, createSharedReader } from "@/ontos/shared-read";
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

beforeEach(async () => {
  refusals = 0;
  network = await serveHttp((request) => {
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (refusals > 0) {
      refusals -= 1;
      return Response.json({ code: "STOREFRONT_AUTHENTICATION_FAILED" }, { status: 401 });
    }
    return Response.json({ ok: true });
  });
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
