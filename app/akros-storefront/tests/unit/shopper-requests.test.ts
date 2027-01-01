import { channel } from "node:diagnostics_channel";
import { expect, it, rstest } from "@rstest/core";
import {
  behindShoppers,
  followShoppers,
  measureCatalogWork,
  observeCatalogWork,
  recordCatalogWork,
  WARM_UP_AGENT,
} from "@/ontos/shopper-requests";
import type { CatalogWorkWindow } from "@/ontos/shopper-requests";
import { serveHttp } from "../support/http";

it("a background step waits for a shopper's page, not for the warm-up's own, and not forever", async () => {
  followShoppers();
  const own: PromiseWithResolvers<Response> = Promise.withResolvers();
  const page: PromiseWithResolvers<Response> = Promise.withResolvers();
  const network = await serveHttp(async (request) =>
    request.headers.get("user-agent") === WARM_UP_AGENT ? await own.promise : await page.promise,
  );
  const ask = async (agent: string) => {
    const answer = await fetch(network.origin, { headers: { "user-agent": agent } });
    return await answer.text();
  };
  const order: string[] = [];
  try {
    const warmUp = ask(WARM_UP_AGENT);
    await rstest.waitFor(() => expect(network.requests).toHaveLength(1));
    await behindShoppers();
    order.push("behind the warm-up's own");
    own.resolve(new Response("own"));
    await warmUp;

    const shopper = ask("shopper");
    await rstest.waitFor(() => expect(network.requests).toHaveLength(2));
    await behindShoppers(300);
    order.push("late by its limit");
    const background = async () => {
      await behindShoppers();
      order.push("background");
    };
    const step = background();
    order.push("page");
    page.resolve(new Response("page"));
    await Promise.all([shopper, step]);
    expect(order).toEqual(["behind the warm-up's own", "late by its limit", "page", "background"]);
  } finally {
    await network.idle();
    await network.close();
  }
});

it("sums catalogue work into one window of closed words and numbers", () => {
  const emit = rstest.fn<(window: CatalogWorkWindow) => void>();
  const stop = observeCatalogWork(emit);
  const visit = { origin: "visitor", phase: "visit", projection: "full", reason: "hit" } as const;
  recordCatalogWork({ ...visit, ms: 2 });
  recordCatalogWork({ ...visit, ms: 5 });
  // Whatever else is published there is dropped whole, or at least its unknown fields are.
  const source = channel("ontos.akros-storefront.catalog-work");
  source.publish({ ...visit, reason: "https://private.invalid/?q=secret" });
  source.publish("private");
  source.publish({
    ...visit,
    items: 3,
    key: "private",
    ms: 1,
    outcome: "ok",
    size: "none",
  });
  stop();
  recordCatalogWork({ ...visit, ms: 9 });
  expect(emit.mock.calls).toEqual([
    [
      {
        event: "storefront.catalog.window",
        startedAt: expect.any(Number),
        windowMs: expect.any(Number),
        work: [{ ...visit, count: 3, items: 3, maxMs: 5, outcome: "ok", size: "none", totalMs: 8 }],
      },
    ],
  ]);
});

const coldFill = () => ({ phase: "fill", reason: "miss" }) as const;
it("passes answers and failures through, also when the window cannot be written", async () => {
  const stop = observeCatalogWork(() => {
    throw new Error("stdout closed");
  });
  const failure = new Error("owner down");
  expect(await measureCatalogWork(coldFill, async () => "answer")).toBe("answer");
  await expect(
    measureCatalogWork(coldFill, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(stop).not.toThrow();
});
