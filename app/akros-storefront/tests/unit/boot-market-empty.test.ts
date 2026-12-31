import { expect, it, rstest } from "@rstest/core";
import { landingAnswered } from "@/ontos/readiness";
import { activeMarketCatalog } from "../support/active-market-catalog";
import { startShop } from "../support/boot-shop";

it("a market that sells nothing yet opens with its own notice", async () => {
  const notice = new Response('<html><section data-market-not-configured=""></section></html>');
  const shop = await startShop("sroubshop", activeMarketCatalog, () => notice.clone());
  try {
    await rstest.waitFor(() => expect(landingAnswered()).toBe(true), { timeout: 10_000 });
  } finally {
    await shop.close();
  }
}, 20_000);
