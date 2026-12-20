import { describe, expect, it } from "@rstest/core";

import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import storefrontConfig from "../../next.config";

const nextConfig = storefrontConfig(PHASE_DEVELOPMENT_SERVER);

describe("public storefront rewrites", () => {
  it("maps public category shortcuts to categories that exist in the feed", async () => {
    const rewrites = await nextConfig.rewrites?.();

    expect(rewrites).toEqual(
      expect.arrayContaining([
        {
          destination: "/kategorie/zavitove-tyce-a-svorniky",
          source: "/zavitove-tyce",
        },
        {
          destination: "/kategorie/kotevni-technikalepidla",
          source: "/kotevni-technika",
        },
        {
          destination: "/kategorie/lanaretezypantyjachtdopln",
          source: "/retezy-a-lana",
        },
      ]),
    );
  });

  it("maps the public M8 nut shortcut to its source family and purchasing variant", async () => {
    const rewrites = await nextConfig.rewrites?.();

    expect(rewrites).toContainEqual({
      destination: "/produkt/matice-sestihranne-0-8-d-din-934-a2?variant=10093400080000",
      source: "/matice-sestihranna-m8-din-934-a2",
    });
  });
});
