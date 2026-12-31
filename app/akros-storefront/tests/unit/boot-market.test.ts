import { expect, it, rstest } from "@rstest/core";
import { markLandingAnswered } from "@/ontos/readiness";
import { activeMarketCatalog } from "../support/active-market-catalog";
import { startShop } from "../support/boot-shop";

it("an open shop whose landing lost its products still warms its search, categories and feeds", async () => {
  markLandingAnswered();
  const shop = await startShop(
    "akros",
    activeMarketCatalog,
    () => new Response('<html><a href="/cs/kategorie/vruty">Vruty</a></html>'),
  );
  try {
    await rstest.waitFor(() => expect(shop.feedReads()).toBeGreaterThan(0), { timeout: 15_000 });
    expect(shop.searched).toEqual(["cs"]);
    expect(shop.visited).toContain("/cs/kategorie/vruty");
    expect(shop.visited).toContain("/cs/blog");
  } finally {
    await shop.close();
  }
}, 25_000);
