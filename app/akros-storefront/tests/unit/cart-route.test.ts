import { stdout } from "node:process";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST } from "@/app/api/ontos/cart/route";

const url = "https://shop.test/api/ontos/cart?email=private";
const json = { "content-type": "application/json", cookie: "session=private" };
const ms = expect.any(Number);
let written: string[];

beforeEach(() => {
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(Date.now() + 60_000));
  written = [];
  rstest.spyOn(stdout, "write").mockImplementation((line) => {
    written.push(String(line));
    return true;
  });
});

afterEach(() => {
  rstest.unstubAllEnvs();
  rstest.restoreAllMocks();
});

/** The one timing record of a call; the callers put "private" wherever a request can carry data. */
const timing = () => {
  const lines = written.filter((line) => line.includes('"storefront.ingress.route"'));
  expect(lines).toHaveLength(1);
  const [line = ""] = lines;
  expect(line).not.toContain("private");
  const record: unknown = JSON.parse(line);
  return record;
};

// The timing of a completed check, with its trace, is proved against an owner in ontos-quote-known-products.test.ts.
describe("the timing of a cart check that ends early", () => {
  it.each([
    {
      body: "private",
      headers: { "content-type": "text/private" },
      phases: { admission: ms },
      status: 415,
      stoppedIn: "admission",
    },
    {
      body: "{private",
      headers: json,
      phases: { admission: ms, body: ms },
      status: 400,
      stoppedIn: "body",
    },
    {
      body: JSON.stringify({ cart: { lines: "private" } }),
      headers: json,
      phases: { admission: ms, body: ms, validation: ms },
      status: 400,
      stoppedIn: "validation",
    },
  ])("names $stoppedIn and nothing the request said", async (refused) => {
    const { body, headers, phases, status, stoppedIn } = refused;
    const response = await POST(new Request(url, { body, headers, method: "POST" }));
    expect(response.status).toBe(status);
    expect(timing()).toEqual({
      abortedMs: null,
      event: "storefront.ingress.route",
      phases,
      route: "quote",
      startedAt: ms,
      status,
      stoppedIn,
      totalMs: ms,
      traceId: null,
    });
  });

  it("says when the caller left while the body was still on its way", async () => {
    const caller = new AbortController();
    const init = {
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('{"cart":"private'));
        },
      }),
      duplex: "half" as const,
      headers: json,
      method: "POST",
      signal: caller.signal,
    };
    const answer = POST(new Request(url, init));
    caller.abort();
    const response = await answer;
    expect(response.status).toBe(499);
    expect(timing()).toMatchObject({
      abortedMs: ms,
      phases: { admission: ms, body: ms },
      status: 499,
      stoppedIn: "body",
    });
  });
});
