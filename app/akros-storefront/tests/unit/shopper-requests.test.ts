import { expect, it, rstest } from "@rstest/core";
import { behindShoppers, followShoppers, WARM_UP_AGENT } from "@/ontos/shopper-requests";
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
