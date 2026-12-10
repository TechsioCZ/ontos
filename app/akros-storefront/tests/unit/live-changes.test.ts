// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  applyLiveFrame,
  followLiveChanges,
  isCurrent,
  liveConnected,
  MERCHANDISE_OWNERS,
  nextLiveChange,
  resetLiveChanges,
} from "@/ontos/live-changes";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  TOKEN_PATH,
  stubStorefrontClient,
  withAccessToken,
} from "../support/owner-relay";

/** Any second owner group of the stream (the main Catalog, Pricing and Inventory). */
const ERP_OWNERS = ["catalog", "pricing", "inventory"] as const;

beforeEach(() => resetLiveChanges());
afterEach(() => vi.unstubAllEnvs());

it("holds an answer read after the stream opened until one of its owners changes", () => {
  expect(isCurrent(1000, MERCHANDISE_OWNERS)).toBe(false);
  applyLiveFrame("retry: 3254\nid: e.45\n: connected", 1000);
  expect(liveConnected()).toBe(true);
  // Read before the stream opened: nothing tells what changed before it.
  expect(isCurrent(999, MERCHANDISE_OWNERS)).toBe(false);
  expect(isCurrent(1001, MERCHANDISE_OWNERS)).toBe(true);
  applyLiveFrame("id: e.46\nevent: change\ndata: inventory,shell", 2000);
  expect(isCurrent(1001, MERCHANDISE_OWNERS)).toBe(true);
  expect(isCurrent(1001, ERP_OWNERS)).toBe(false);
  expect(isCurrent(2001, ERP_OWNERS)).toBe(true);
  // Pings change nothing; a reset changes every owner.
  applyLiveFrame("id: e.46\n: ping", 3000);
  expect(isCurrent(1001, MERCHANDISE_OWNERS)).toBe(true);
  applyLiveFrame("id: e.47\nevent: reset\ndata: all", 4000);
  expect(isCurrent(2001, MERCHANDISE_OWNERS)).toBe(false);
  expect(isCurrent(4001, ERP_OWNERS)).toBe(true);
});

it("follows the Shell's stream with the storefront token, company and owners, and is not current once it ends", async () => {
  const encoder = new TextEncoder();
  const stream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("retry: 3000\nid: e.1\n: connected\n\n"));
      stream.resolve(controller);
    },
  });
  const network = await serveHttp(
    withAccessToken(() => new Response(body, { headers: { "content-type": "text/event-stream" } })),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const connected = nextLiveChange(1000);
  const following = followLiveChanges([...MERCHANDISE_OWNERS, ...ERP_OWNERS]);
  let ended = false;
  try {
    await Promise.race([connected, following]);
    expect(liveConnected()).toBe(true);
    const controller = await stream.promise;
    const opened = network.requests.find((request) => !request.url.endsWith(TOKEN_PATH));
    expect(opened?.url).toBe(`${network.origin}/shell-super-app-api/live-changes`);
    expect(opened?.method).toBe("GET");
    expect(Object.fromEntries(opened?.headers ?? [])).toMatchObject({
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
      "x-ontos-legal-entity-id": "71000000-0000-4000-8000-000000000024",
      "x-ontos-live-audiences": "merchandise,catalog,pricing,inventory",
    });
    const readAt = 1001;
    expect(isCurrent(readAt, ERP_OWNERS)).toBe(true);
    now.mockReturnValue(2000);
    const changed = nextLiveChange(1000);
    controller.enqueue(encoder.encode("id: e.2\nevent: change\ndata: catalog\n\n"));
    await Promise.race([changed, following]);
    expect(isCurrent(readAt, ERP_OWNERS)).toBe(false);
    expect(isCurrent(readAt, MERCHANDISE_OWNERS)).toBe(true);

    controller.close();
    ended = true;
    await following;
    expect(liveConnected()).toBe(false);
    expect(isCurrent(2001, MERCHANDISE_OWNERS)).toBe(false);
  } finally {
    if (!ended) {
      const controller = await stream.promise;
      controller.close();
    }
    await Promise.allSettled([following]);
    await network.close();
    now.mockRestore();
  }
});

it("refuses a stream the Shell does not open", async () => {
  const network = await serveHttp(withAccessToken(() => new Response(null, { status: 401 })));
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  try {
    await expect(followLiveChanges(MERCHANDISE_OWNERS)).rejects.toThrow("HTTP 401");
    expect(liveConnected()).toBe(false);
  } finally {
    await network.close();
  }
});

it("subscribes before returning and removes both notified and expired subscriptions", async () => {
  vi.useFakeTimers();
  try {
    const timers = vi.getTimerCount();
    const changed = nextLiveChange(1000);
    expect(vi.getTimerCount()).toBe(timers + 1);
    applyLiveFrame(": connected", 1000);
    expect(vi.getTimerCount()).toBe(timers);
    await changed;

    const expired = nextLiveChange(1000);
    vi.advanceTimersByTime(999);
    expect(vi.getTimerCount()).toBe(timers + 1);
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(timers);
    await expired;
    applyLiveFrame("event: reset\ndata: all", 2000);
    expect(vi.getTimerCount()).toBe(timers);
  } finally {
    vi.useRealTimers();
  }
});

it("ignores unrelated fields and empty owners while retaining multiline owner data and frame order", () => {
  applyLiveFrame(": connected", 1000);
  applyLiveFrame("retry: 3000\nid: ignored\ndata: merchandise", 2000);
  expect(isCurrent(1001, MERCHANDISE_OWNERS)).toBe(true);
  applyLiveFrame("event: change\ndata: catalog,\ndata: pricing, ,inventory,", 3000);
  expect(isCurrent(1001, MERCHANDISE_OWNERS)).toBe(true);
  expect(isCurrent(1001, ERP_OWNERS)).toBe(false);
  expect(isCurrent(3000, ERP_OWNERS)).toBe(true);
  expect(isCurrent(1001, [""])).toBe(true);
  applyLiveFrame("event: reset\ndata: all", 4000);
  expect(isCurrent(3000, ERP_OWNERS)).toBe(false);
  expect(isCurrent(4000, ERP_OWNERS)).toBe(true);
});

it("disconnects when an unfinished stream frame exceeds the size limit", async () => {
  const network = await serveHttp(
    withAccessToken(
      () =>
        new Response(`: connected\n\n${"x".repeat(64_001)}`, {
          headers: { "content-type": "text/event-stream" },
        }),
    ),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  try {
    await expect(followLiveChanges(MERCHANDISE_OWNERS)).rejects.toThrow("frame too large");
    expect(liveConnected()).toBe(false);
    expect(isCurrent(Date.now(), MERCHANDISE_OWNERS)).toBe(false);
  } finally {
    await network.close();
  }
});
